import { URL } from "node:url";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { adaptAccountableDashboard } from "../accountable";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { getReserveAdapter } from "../index";
import { validateAdapterOutput } from "../validate";
import apxusd from "@shared/data/stablecoins/coins/apxusd-apyx.json";
import usdu from "@shared/data/stablecoins/coins/usdu-unitas.json";
import xgld from "@shared/data/stablecoins/coins/xgld-unitas.json";
import yusd from "@shared/data/stablecoins/coins/yusd-aegis.json";
import yzusd from "@shared/data/stablecoins/coins/yzusd-yuzu.json";
import utyxsy from "@shared/data/stablecoins/coins/uty-xsy.json";
import usn from "@shared/data/stablecoins/coins/usn-noon.json";
import trusd from "@shared/data/stablecoins/coins/trusd-tori.json";
import toriPayload from "./fixtures/accountable-tori-2026-09-30.json";
import {
  ACCOUNTABLE_MAPPING_CASES,
  APYX_2026_07_27_PAYLOAD,
  APYX_RESERVE_PARAMS,
  makeApyxGuardPayload,
  makeTimestampedYuzuPayload,
  NEUTRL_TYPE_SPLIT_CAPTURE,
  TORI_ASSET_BREAKDOWN_CAPTURE,
  USN_DEPLOYMENT_CAPTURE,
  YUZU_SIGNED_EXPOSURE_CAPTURE,
} from "./accountable.test-support";
import { adapterCoins, installAdapterNetwork, runAdapter } from "./reserve-adapter.test-support";
import { DASHBOARD_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";

const octoberCapture = readGzipJsonFixture<{ yuzu: Parameters<typeof adaptAccountableDashboard>[0] }>(new URL("./fixtures/accountable-oct7-2026.json.gz", import.meta.url));

const toriCapture = { ...toriPayload, data: { ...toriPayload.data, ts: String(toriPayload.data.ts) } };
const toriParams = parseLiveReserveAdapterParams("accountable", trusd.liveReservesConfig.params);

// Production removed NUSD's live config after its endpoint stopped resolving.
// Keep this inline mapping fixture to exercise the reviewed historical
// Accountable shape without re-enabling that production feed.
const NEUTRL_ACCOUNTABLE_TEST_CONFIG: LiveReservesConfig = {
  adapter: "accountable",
  version: 1,
  semantics: "protocol-reserve",
  breakerScope: "nusd-neutrl",
  display: {
    url: "https://accountable.neutrl.finance/",
    label: "Accountable Dashboard",
  },
  inputs: {
    primary: {
      kind: "http-json",
      url: "https://cache.accountable.capital/dashboard/neutrl",
    },
  },
  params: {
    bucket: "type_split",
    riskMap: {
      Stablecoin: "low",
      ETH: "very-low",
      "OTC Aggregate": "high",
      Other: "high",
      JLP: "high",
      "Protocol Owned Liquidity": "high",
    },
    renameMap: {
      Stablecoin: "Stablecoin reserves",
      ETH: "ETH collateral",
      "OTC Aggregate": "OTC aggregate positions",
      Other: "Other reserve assets",
      JLP: "JLP (Jupiter Perps LP token)",
    },
  },
};

/** yzUSD's production config; cases that need another coin declare their own `config`. */
const config = yzusd.liveReservesConfig as LiveReservesConfig;

const dashboardPayload = <Data extends Record<string, unknown>>(data: Data) => ({ res: "ok" as const, data });

async function runAccountablePayload(config: LiveReservesConfig, data: Record<string, unknown>) {
  const primary = config.inputs.primary;
  if (primary.kind !== "http-json") {
    throw new Error("expected Accountable primary input to be http-json");
  }

  const coin = {
    id: config.breakerScope ?? "accountable-test",
    symbol: "TEST",
    liveReservesConfig: config,
  } as StablecoinMeta;
  const { result } = await runAdapter("accountable", coin, {
    network: {
      json: {
        [primary.url]: dashboardPayload(data),
      },
    },
  });
  return result;
}

const validateAccountable = (result: Parameters<typeof validateAdapterOutput>[0], now?: number) =>
  validateAdapterOutput(result, { adapter: getReserveAdapter("accountable") ?? undefined, ...(now === undefined ? {} : { now }) });

const reserveBucket = (name: string, value: number | string) => ({ name, value });

const runReservePayload = (config: LiveReservesConfig, collateralization: number, ts: string, reserves: Record<string, unknown>) =>
  runAccountablePayload(config, { collateralization, ts, reserves });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("adaptAccountableDashboard", () => {
  it("replays Yuzu's October signed book with conservative LP/PT classification but no certified identities", async () => {
    const { result } = await runAdapter("accountable", "yzusd-yuzu", {
      network: { json: { "https://cache.accountable.capital/dashboard/yuzu": octoberCapture.yuzu } },
      nowSec: Date.parse("2026-10-07T20:47:43Z") / 1000,
    });
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-10-07T13:44:59Z") / 1000);
    expect(result.metadata?.signedBucketTotalResidual).toBeCloseTo(2_349_563.1561, 3);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "signed-negative-bucket", effect: "degraded" }));
    for (const [sourceKey, name] of [
      ["accountable:yuzu:deployment:agora-ausd-lp", "Agora AUSD LP"],
      ["accountable:yuzu:deployment:re-pt-reusd", "Re reUSD principal-token position"],
    ]) {
      const slice = result.slices.find((entry) => entry.sourceKey === sourceKey);
      expect(slice).toMatchObject({ name, risk: "high", sourceKey });
      expect(slice?.coinId).toBeUndefined();
      expect(slice?.depType).toBeUndefined();
    }
  });

  it("classifies unmapped synthetic Yuzu labels without certifying claim identities", async () => {
    // Official exposure_split observed 2026-10-19 includes all four labels,
    // including both [AAVE]_USDT and [Aave]_USDT. Values are synthetic.
    const config = structuredClone(yzusd.liveReservesConfig) as LiveReservesConfig;
    const params = parseLiveReserveAdapterParams("accountable", config.params);
    // Freeze the no-identity premise independently of later reviewed mappings.
    for (const label of ["[AAVE]_USDT", "[Global_Dollar]_USDG", "[Sky]_sUSDS_Loop"]) {
      delete params.coinIdMap?.[label];
      delete params.depTypeMap?.[label];
    }
    config.params = params;
    const result = await runAccountablePayload(config, makeTimestampedYuzuPayload({
      exposure_split: {
        "[AAVE]_USDT": { "": 350 },
        "[Global_Dollar]_USDG": { "": 300 },
        "[Sky]_sUSDS_Loop": { "": 200 },
        "[Aave]_AUSD": { "": 100 },
        "[Aave]_USDT": { "": 50 },
      },
    }));
    for (const [sourceKey, name, risk, pct] of [
      ["accountable:yuzu:deployment:aave-usdt-uppercase", "Aave USDT (uppercase source label)", "medium", 35],
      ["accountable:yuzu:deployment:global-dollar-usdg", "Global Dollar USDG", "low", 30],
      ["accountable:yuzu:deployment:sky-susds-loop", "Sky sUSDS loop", "high", 20],
      ["accountable:yuzu:deployment:aave-ausd", "Aave AUSD", "medium", 10],
    ] as const) {
      const slice = result.slices.find((entry) => entry.sourceKey === sourceKey);
      expect(slice).toMatchObject({ name, risk, pct });
      expect(slice?.coinId).toBeUndefined();
      expect(slice?.depType).toBeUndefined();
    }
    expect(new Set(result.slices.map((slice) => slice.sourceKey)).size).toBe(5);
    expect(result.slices).toContainEqual(expect.objectContaining({
      sourceKey: "accountable:yuzu:deployment:aave-usdt", pct: 5, coinId: "usdt-tether",
    }));
    expect(result.warnings ?? []).toEqual([]);
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-08-24T07:31:16Z") / 1000);
  });

  it("links Yuzu's direct Sky USDS bucket from registry params and retains the signed Ethena leg", async () => {
    const result = await runAccountablePayload(config, makeTimestampedYuzuPayload({
      exposure_split: {
        "[Sky]_USDS": { "": 250 }, "[Sky]_USDS_Staking": { "": 1_000 }, "[Ethena]_sUSDe_Loop": { "": -250 },
      },
    }));
    expect(result.slices).toContainEqual(expect.objectContaining({
      name: "Sky USDS", sourceKey: "accountable:yuzu:deployment:sky-usds",
      coinId: "usds-sky", depType: "collateral", risk: "low", pct: 20,
    }));
    expect(result.slices).toContainEqual(expect.objectContaining({ coinId: "susds-sky", pct: 80 }));
    expect(result.metadata?.signedBucketNames).toEqual(["[Ethena]_sUSDe_Loop"]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "signed-negative-bucket", effect: "degraded" }));
  });

  it("still degrades material unseen Yuzu buckets after the reviewed October label additions", async () => {
    const result = await runAccountablePayload(yzusd.liveReservesConfig as LiveReservesConfig, makeTimestampedYuzuPayload({
      exposure_split: { "[Sky]_sUSDS_Loop": { "": 800 }, "[Unreviewed]_New_Loop": { "": 200 } },
    }));
    expect(result.metadata?.unknownExposurePct).toBe(20);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "unmapped-bucket", effect: "degraded" }));
    expect(result.slices).toContainEqual(expect.objectContaining({
      name: "Unknown / unmapped Accountable buckets", pct: 20, risk: "high",
    }));
  });

  it.each(ACCOUNTABLE_MAPPING_CASES)("maps $name into reserve slices", (testCase) => {
    const result = adaptAccountableDashboard(
      dashboardPayload({
        collateralization: testCase.collateralization,
        ts: testCase.ts,
        reserves: { [testCase.bucket]: testCase.buckets },
      }),
      testCase.params,
    );
    expect(result.slices).toEqual(testCase.expected);
  });

  it("reconciles signed reserves_split buckets without emitting negative reserve slices", () => {
    const result = adaptAccountableDashboard(
      dashboardPayload({
        collateralization: 1,
        ts: "1785150653410",
        reserves: {
          total_reserves: 900,
          reserves_split: [
            reserveBucket("Base", 600),
            reserveBucket("Avalanche", 400),
            reserveBucket("Ethereum", -100),
          ],
        },
      }),
      {
        bucket: "reserves_split",
        riskMap: {
          Base: "medium",
          Avalanche: "high",
          Ethereum: "medium",
        },
      },
    );

    expect(result.slices).toEqual([
      { name: "Base", pct: 60, risk: "medium" },
      { name: "Avalanche", pct: 40, risk: "high" },
    ]);
    expect(result.warnings?.map((warning) => warning.code)).toEqual([
      "signed-negative-bucket",
    ]);
    expect(result.metadata).toMatchObject({
      breakdownCount: 3,
      mappedBucketCount: 2,
      signedBucketNames: ["Ethereum"],
      signedBucketValue: -100,
      totalReserves: 900,
    });
  });


  it("retains every USN deployment bucket and the signed same-snapshot residual without changing classifications", async () => {
    const config = usn.liveReservesConfig as LiveReservesConfig;

    const { dashboardTimestamp, totalReserves, deployment } = USN_DEPLOYMENT_CAPTURE;

    const result = await runReservePayload(config, 1.013786, dashboardTimestamp, {
        interval: "live",
        verifiability: "100",
        total_reserves: totalReserves,
        deployment,
      });

    const bucketTotal = Object.values(deployment).reduce((sum, value) => sum + value, 0);
    expect(result.metadata?.deploymentSnapshot).toEqual({
      buckets: Object.entries(deployment).map(([name, value]) => ({ name, value })),
      bucketTotal,
      totalReserves,
      reconciliationResidual: totalReserves - bucketTotal,
      dashboardTimestamp,
    });
    expect(result.metadata).toMatchObject({
      dashboardTimestamp,
      sourceTimestamp: 1_785_194_915,
      freshnessMode: "verified",
    });
    // NC-118: this bucket holds Dinari's tokenized JAAA ETF, not the tracked Anemoy fund.
    const jaaa = result.slices.find((slice) => slice.sourceKey === "accountable:noon:deployment:clos-jaaa");
    expect(jaaa).toMatchObject({ name: "CLOs (JAAA)", risk: "high" });
    expect(jaaa?.coinId).toBeUndefined();
    expect(jaaa?.depType).toBeUndefined();
    expect(result.slices.filter((slice) => slice.coinId != null)).toEqual([]);
    expect(result.slices).toContainEqual(expect.objectContaining({
      name: "Other / unmapped Accountable buckets",
      sourceKey: "accountable:noon:deployment:other",
      risk: "high",
    }));
    expect(result.slices).toContainEqual(expect.objectContaining({
      name: "US Treasury Bills",
      sourceKey: "accountable:noon:deployment:us-treasury-bills",
    }));
    expect(result.slices).toContainEqual(expect.objectContaining({
      name: "Funding Rate (BTC)",
      pct: expect.closeTo(0.0000027942145582178365, 12),
    }));
  });

  it("recognizes the Hyperliquid deployment label without inheriting the older HYPE-only identity", async () => {
    const result = await runReservePayload(usn.liveReservesConfig as LiveReservesConfig, 1, "2026-10-06T06:00:00Z", {
        total_reserves: 100,
        deployment: { "Private Credit (Fasanara FTAC)": 83.42, "Funding Rate Arb (Hyperliquid)": 16.58 },
      });

    expect(result.slices).toContainEqual({
      name: "Funding Rate Arb (Hyperliquid)",
      sourceKey: "accountable:noon:deployment:funding-rate-arb-hyperliquid",
      pct: expect.closeTo(16.58, 8),
      risk: "high",
    });
    expect(result.slices.some((slice) => slice.sourceKey === "accountable:noon:deployment:funding-rate-arb-hype")).toBe(false);
    expect(result.slices.every((slice) => slice.coinId == null && slice.depType == null)).toBe(true);
    expect(result.metadata).toMatchObject({ breakdownCount: 2, mappedBucketCount: 2 });
    expect(result.metadata).not.toHaveProperty("unknownExposurePct");
    expect(result.warnings?.some((warning) => warning.code === "unmapped-bucket")).not.toBe(true);
  });

  it.each([
    ["Noon deployment", usn.liveReservesConfig, { deployment: { "Funding Rate Arb (Hyperliquid)": 70, "Unreviewed strategy": 30 } }],
    ["XGLD location", xgld.liveReservesConfig, { reserves_split: [reserveBucket("Binance", 70), reserveBucket("Unreviewed venue", 30)] }],
  ])("still degrades material unknown exposure in %s", async (_name, config, buckets) => {
    const result = await runReservePayload(config as LiveReservesConfig, 1, "2026-10-06T06:00:00Z", { total_reserves: 100, ...buckets });

    expect(result.metadata?.unknownExposurePct).toBe(30);
    expect(result.slices).toContainEqual({
      name: "Unknown / unmapped Accountable buckets", pct: 30, risk: "high",
    });
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "unmapped-bucket", effect: "degraded",
    }));
  });






  it("preserves unmapped buckets as explicit unknown exposure instead of defaulting them to medium risk", async () => {
    const config: LiveReservesConfig = {
      adapter: "accountable",
      version: 1,
      semantics: "protocol-reserve",
      inputs: { primary: { kind: "http-json", url: "https://example.com" } },
      params: {
        bucket: "type",
        riskMap: { Stablecoin: "low" },
      },
    };

    const result = await runReservePayload(config, 1.01, "2026-03-20T00:00:00Z", {
        type: {
          Stablecoin: 70,
          "New Bucket": 30,
        },
      });

    expect(result.slices).toEqual([
      { name: "Stablecoin", pct: 70, risk: "low" },
      { name: "Unknown / unmapped Accountable buckets", pct: 30, risk: "high" },
    ]);
    expect(result.metadata).toMatchObject({
      unknownBucketCount: 1,
      unknownBucketNames: ["New Bucket"],
      unknownExposurePct: 30,
    });
    expect(result.metadata?.redemption).toBeUndefined();
    expect(validateAccountable(result).valid).toBe(true);
    expect(result.warnings?.[0]).toMatchObject({
      code: "unmapped-bucket",
      effect: "degraded",
    });
  });

  it("maps reviewed Apyx own claims out of both sides of the reserve accounting", async () => {
    const result = await runReservePayload(apxusd.liveReservesConfig as LiveReservesConfig, 1.000102, "1789502434250", {
        total_reserves: 307593129.35, total_supply: 307573514.82,
        inventory: 61062157.37285687, pol: 53894639.55179605,
        reserves_split: [
          reserveBucket("STRC", 167094567.4), reserveBucket("Inventory", 61062157.37),
          reserveBucket("Protocol Owned Liquidity", 53894639.55),
          reserveBucket("Cash & Equivalents", 25534632.39), reserveBucket("Other", 7132.64),
        ],
      });
    expect(result.warnings ?? []).toEqual([]);
    // This September payload is independent of the refreshed catalog composition.
    expect(result.slices).toEqual([
      {
        sourceKey: "accountable:apyx:deployment:strc",
        name: "STRC / STRCx (Strategy preferred-equity exposure)",
        pct: expect.closeTo(86.74094097006268, 8),
        risk: "high",
      },
      {
        sourceKey: "accountable:apyx:deployment:cash-equivalents",
        name: "Cash & Equivalents (cash, stablecoins, bills and DeFi positions)",
        pct: expect.closeTo(13.255356384693812, 8),
        risk: "medium",
      },
      {
        sourceKey: expect.any(String),
        name: "Other",
        pct: expect.closeTo(0.0037026452435144092, 8),
        risk: expect.any(String),
      },
    ]);
    expect(result.metadata?.collateralizationBasis).toBe("net-of-protocol-owned");
    expect(result.metadata?.collateralizationReconciliation).toMatchObject({ basis: "net-of-protocol-owned", grossRatio: expect.any(Number), netRatio: expect.any(Number) });
    expect(result.metadata?.selfIssuedAccounting).toMatchObject({
      grossReservesUsd: 307593129.35, grossSupplyUsd: 307573514.82,
      netExternalReservesUsd: expect.closeTo(192636332.42534712, 5), netRedeemableClaimsUsd: expect.closeTo(192616717.8953471, 5),
      excludedSelfClaims: [{ name: "Inventory", valueUsd: 61062157.37285687 }, { name: "Protocol Owned Liquidity", valueUsd: 53894639.55179605 }],
    });
  });

  it("fetches the Apyx dashboard through its catalog endpoint", async () => {
    const config = apxusd.liveReservesConfig as LiveReservesConfig;
    const primary = config.inputs.primary;
    if (primary.kind !== "http-json") throw new Error("expected Apyx Accountable input to be http-json");

    const network = installAdapterNetwork({
      json: {
        [primary.url]: dashboardPayload({
          collateralization: 1,
          ts: "1784376607058",
          reserves: {
            total_reserves: 100, total_supply: 100, inventory: 0, pol: 0,
            reserves_split: [reserveBucket("Cash & Equivalents", 100), reserveBucket("Inventory", 0), reserveBucket("Protocol Owned Liquidity", 0)],
          },
        }),
      },
    });
    const { result } = await runAdapter("accountable", "apxusd-apyx", {
      network,
      nowSec: 1_784_376_608,
    });

    expect(network.requests.map((request) => request.url)).toEqual([primary.url]);
    expect(result.slices).toEqual([{
      sourceKey: "accountable:apyx:deployment:cash-equivalents",
      name: "Cash & Equivalents (cash, stablecoins, bills and DeFi positions)",
      pct: 100,
      risk: "medium",
    }]);
  });

  it("fails closed when the configured reserve bucket is dropped upstream", async () => {
    const config = apxusd.liveReservesConfig as LiveReservesConfig;

    await expect(runReservePayload(config, 1, "1784376607058", {
        total_reserves: { value: 100, name: "Total Reserves" },
      })).rejects.toThrow(/Unsupported Accountable bucket/);
  });
  it("treats Unitas deployment buckets as the same high-risk strategy basket", async () => {
    const config = usdu.liveReservesConfig as LiveReservesConfig;

    const result = await runReservePayload(config, 1.059395, "1784376513803", {
        interval: "live",
        verifiability: "100",
        total_reserves: { value: 100, name: "Total Reserves" },
        reserves_split: [
          reserveBucket("Binance", 50.6),
          reserveBucket("Solana", 48.3),
          reserveBucket("BNB Smart Chain", 1.1),
        ],
      });

    expect(result.slices).toEqual([
      { sourceKey: "accountable:unitas:deployment:binance", name: "Binance", pct: 50.6, risk: "high" },
      { sourceKey: "accountable:unitas:deployment:solana", name: "Solana", pct: 48.3, risk: "high" },
      { sourceKey: "accountable:unitas:deployment:bnb-smartchain", name: "BNB Smart Chain", pct: 1.1, risk: "high" },
    ]);
    expect(result.warnings?.some((warning) => warning.code === "unmapped-bucket")).not.toBe(true);
    expect(result.slices.every((slice) => slice.coinId == null && slice.depType == null && slice.assetClass == null)).toBe(true);
  });

  it.each([
    [null, "expected a JSON object"],
    [{ res: "upstream-debug-secret" }, "non-ok res status (string)"],
    [{ res: "ok", data: {} }, "missing or non-object data.reserves field"],
  ])("reports XGLD's invalid envelope without emitting upstream values", async (payload, reason) => {
    await expect(runAdapter("accountable", "xgld-unitas", {
      network: { json: { [xgld.liveReservesConfig.inputs.primary.url]: payload } },
    })).rejects.toThrow(new Error(`Accountable dashboard returned an invalid response: ${reason} (HTTP 200, JSON)`));
  });

  it("distinguishes an XGLD HTML response from a JSON envelope mismatch", async () => {
    await expect(runAdapter("accountable", "xgld-unitas", {
      network: { html: { [xgld.liveReservesConfig.inputs.primary.url]: "<html>Sign in</html>" } },
    })).rejects.toThrow("JSON parse failed (HTTP 200, HTML)");
  });

  it("maps XGLD's reviewed gross location labels without claiming net backing or custody", async () => {
    const result = await runReservePayload(xgld.liveReservesConfig as LiveReservesConfig, 1, "2026-10-06T06:00:00Z", {
        total_reserves: 100,
        reserves_split: [reserveBucket("Binance", 98.08), reserveBucket("BNB Smart Chain", 1.92)],
      });

    expect(result.slices).toEqual([
      { sourceKey: "accountable:unitas:xgld:binance", name: "Binance", pct: expect.closeTo(98.08, 8), risk: "high" },
      { sourceKey: "accountable:unitas:xgld:bnb-smartchain", name: "BNB Smart Chain", pct: expect.closeTo(1.92, 8), risk: "high" },
    ]);
    expect(result.metadata).toMatchObject({ breakdownCount: 2, mappedBucketCount: 2 });
    expect(result.metadata).not.toHaveProperty("unknownExposurePct");
    expect(result.warnings?.some((warning) => warning.code === "unmapped-bucket")).not.toBe(true);
    expect(result.slices.every((slice) => slice.coinId == null && slice.depType == null && slice.assetClass == null)).toBe(true);
  });


  it.each([
    ["SECRET_TOKEN_XYZ", /^Accountable reserves_split\[3\]\.value has invalid value \(string\)$/],
    [0, /zero value: Other, SATA, STRC/],
  ])("rejects invalid Apyx reserves_split with Other at %s", async (other, error) => {
    const config = apxusd.liveReservesConfig as LiveReservesConfig;
    await expect(runReservePayload(config, 1.001022, "1780583904415", {
        total_reserves: { value: other === 0 ? 180_040_870.38 : 476_302_149.26, name: "Total Reserves" },
        ...(other === 0 ? { total_supply: 180_040_870.38 / 1.001022, inventory: 0, pol: 0 } : {}),
        reserves_split: [
          reserveBucket("STRC", other === 0 ? 0 : -296_181_048.36),
          reserveBucket("Cash & Equivalents", 180_040_870.38),
          reserveBucket("SATA", 0),
          reserveBucket("Other", other),
          ...(other === 0 ? [reserveBucket("Inventory", 0), reserveBucket("Protocol Owned Liquidity", 0)] : []),
        ],
      })).rejects.toThrow(error);
  });

  it("rejects Accountable bucket totals that materially diverge from total_reserves", () => {
    expect(() => adaptAccountableDashboard(
      dashboardPayload(makeTimestampedYuzuPayload({ reserves_split: [reserveBucket("Cash & Equivalents", 100)] })),
      {
        bucket: "reserves_split",
        riskMap: { "Cash & Equivalents": "very-low" },
      },
    )).toThrow(/bucket total 100 does not match total_reserves 1000/);
  });

  it("omits configured Accountable buckets from total_reserves reconciliation and reserve slices", async () => {
    const config = yusd.liveReservesConfig as LiveReservesConfig;

    const result = await runReservePayload(config, 1.002841, "1781948757311", {
        interval: "live",
        verifiability: "100",
        total_reserves: { value: 36_193_106.94, name: "Total Reserves" },
        reserves_split: [
          reserveBucket("Copper", 26_197_666.041081343),
          reserveBucket("Fireblocks", 9_990_180.9994548),
          reserveBucket("Insurance Fund", 591_806.76),
          reserveBucket("Binance", 5_130.378053203912),
          reserveBucket("Ethereum Chain", 122.0547387685523),
          reserveBucket("BNB Smart Chain", 7.46933060805061),
        ],
      });

    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      totalReserves: 36_193_106.94,
      totalReservesExcludedBuckets: ["Insurance Fund"],
    });
    expect(result.slices).not.toContainEqual(expect.objectContaining({
      name: "Insurance Fund",
    }));
    const totalPct = result.slices.reduce((sum, slice) => sum + slice.pct, 0);
    expect(totalPct).toBeCloseTo(100, 1);
    expect(validateAccountable(result, Date.UTC(2026, 5, 20, 10) / 1000).valid).toBe(true);
  });

  it("maps the current Yuzu Accountable exposure buckets without unknown exposure warnings", async () => {

    const result = await runReservePayload(config, 1.101272, "2026-05-11T23:13:49.469Z", {
        exposure_split: {
          "[Securitize]_VBILL_Loop": { value: 10 },
          "[Superstate]_USTB_Loop": { value: 10 },
          "[Ethena]_USDe_Loop": { value: 10 },
          "[Ethena]_USDe": { value: 10 },
          "[Maple]_syrupUSDT_Loop": { value: 10 },
          "Liquidity_Buffer": { value: 10 },
          "[Paypal]_PYUSD_Loop": { value: 10 },
          "[Ethena]_sUSDe_Loop": { value: 10 },
          "[Aave]_USDT": { value: 10 },
          "[Aave]_Gho": { value: 10 },
          "[MegaEth]_USDm": { value: 10 },
          "[Maple]_syrupUSDC_Loop": { value: 10 },
          "[Maple]_syrupUSDT": { value: 10 },
          "[Sky]_PT_sUSDS_Loop": { value: 10 },
          "Rest_of_Assets": { value: 10 },
          "[Aave]_Gho_Savings": { value: 10 },
          "[Paxos]_USDG": { value: 10 },
          "[Sky]_sUSDS": { value: 10 },
        },
      });

    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      bucket: "exposure_split",
      breakdownCount: 18,
      mappedBucketCount: 18,
    });
    expect(result.metadata?.unknownBucketCount).toBeUndefined();
    expect(result.metadata?.unknownExposurePct).toBeUndefined();
    for (const [name, risk, coinId] of [
      ["Ethena USDe loop", "high", "usde-ethena"],
      ["Ethena USDe", "high", "usde-ethena"],
      ["Aave GHO", "medium", "gho-aave"],
      ["MegaETH USDm", "low", "usdm-mega"],
      ["Maple syrupUSDT", "medium", "syrupusdt-maple"],
      ["Sky PT sUSDS loop", "high", "susds-sky"],
      ["Paxos USDG", "low", "usdg-paxos"],
    ]) {
      expect(result.slices).toContainEqual(expect.objectContaining({
        name, risk, coinId, pct: expect.closeTo(100 / 18, 8), depType: "collateral",
      }));
    }
    expect(result.slices).toContainEqual({ name: "[Sky]_sUSDS", risk: "high", pct: 100 / 18 });
    expect(validateAccountable(result, Date.UTC(2026, 4, 12) / 1000).valid).toBe(true);
  });

  it("links Yuzu mGLOBAL and mGLO exposures with reviewed risk labels", async () => {

    const result = await runReservePayload(config, 1, "2026-08-07T05:13:55.000Z", {
        exposure_split: {
          "[Fasanara]_mGLOBAL_Loop": { "": 60 },
          "[Fasanara]_mGLO_Loop": { "": 40 },
        },
      });

    expect(result.slices).toContainEqual(expect.objectContaining({
      name: "Fasanara mGLOBAL loop",
      pct: 60,
      risk: "high",
      coinId: "mglobal-midas-fasanara",
      depType: "collateral",
    }));
    expect(result.slices).toContainEqual({
      sourceKey: "accountable:yuzu:deployment:fasanara-mglo-loop",
      name: "Fasanara mGLO loop",
      pct: 40,
      risk: "high",
      coinId: "mglo-midas-fasanara",
      depType: "collateral",
    });
    expect(validateAccountable(result, Date.UTC(2026, 7, 7, 6) / 1000).valid).toBe(true);
  });

  it("maps new Yuzu USDG positions without inventing token links and keeps the dust signed bucket informational", async () => {
    const result = await runAccountablePayload(config, makeTimestampedYuzuPayload({
      exposure_split_ts: "2026.09.11 15:47:21 UTC",
      exposure_split: {
        "[Aave]_USDG": { "": 401060.966095 },
        "[Global_Dollar]_PT_USDG_Loop": { "": 1095824.4201706 },
        "[Sky]_sUSDS_Loop": { "": -0.106673148760028 },
        Liquidity_Buffer: { "": 57317555.79365808 },
      },
      timeline: [{ ts: String(Date.parse("2026-09-11T15:47:21Z")), reserves: 59000823.4 }],
    }));
    const aave = result.slices.find((slice) => slice.sourceKey === "accountable:yuzu:deployment:aave-usdg");
    const loop = result.slices.find((slice) => slice.sourceKey === "accountable:yuzu:deployment:global-dollar-pt-usdg-loop");
    expect(aave).toMatchObject({ name: "Aave USDG", risk: "medium" });
    expect(loop).toMatchObject({ name: "Global Dollar USDG Pendle PT loop", risk: "high" });
    for (const slice of [aave, loop]) {
      expect(slice?.coinId).toBeUndefined();
      expect(slice?.depType).toBeUndefined();
    }
    expect(result.warnings?.map((warning) => warning.code)).toEqual(["signed-negative-bucket"]);
    expect(result.warnings?.[0]).toMatchObject({ severity: "info", effect: "info" });
    expect(result.warnings?.[0]?.message).toContain("[Sky]_sUSDS_Loop (0.00% of positive reserve buckets)");
    expect(result.metadata?.sourceTimestamp).toBe(Date.parse("2026-09-11T15:47:21Z") / 1000);
    expect(result.metadata?.unknownBucketCount).toBeUndefined();
  });

  it("keeps sub-material signed exposure informational while material signed exposure still degrades", async () => {

    const subMaterial = await runReservePayload(config, 1, "1787848065315", {
        exposure_split: {
          Liquidity_Buffer: { "": 100 },
          "[Sky]_sUSDS_Loop": { "": -4 },
        },
      });
    expect(subMaterial.warnings).toEqual([
      expect.objectContaining({ code: "signed-negative-bucket", severity: "info", effect: "info" }),
    ]);
    expect(subMaterial.slices.map((slice) => slice.name)).toEqual(["Liquidity buffer"]);
    expect(subMaterial.metadata).toMatchObject({ signedBucketNames: ["[Sky]_sUSDS_Loop"], signedBucketValue: -4 });

    const material = await runReservePayload(config, 1, "1787848065315", {
        exposure_split: {
          Liquidity_Buffer: { "": 100 },
          "[Sky]_sUSDS_Loop": { "": -6 },
        },
      });
    expect(material.warnings).toEqual([
      expect.objectContaining({ code: "signed-negative-bucket", severity: "warning", effect: "degraded" }),
    ]);
    expect(material.slices.map((slice) => slice.name)).toEqual(["Liquidity buffer"]);
  });

  it("maps the new Yuzu [Re]_reUSD_LP and [Morpho]_USDC buckets with reviewed classifications", async () => {

    const result = await runReservePayload(config, 1.101272, "1781945117382", {
        exposure_split: {
          "[Re]_reUSD_LP": { value: 30 },
          "[Morpho]_USDC": { value: 70 },
        },
      });

    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      bucket: "exposure_split",
      breakdownCount: 2,
      mappedBucketCount: 2,
    });
    expect(result.metadata?.unknownBucketCount).toBeUndefined();
    expect(result.slices).toContainEqual(expect.objectContaining({
      sourceKey: "accountable:yuzu:deployment:re-reusd-lp",
      name: "Re reUSD LP",
      pct: 30,
      risk: "high",
      coinId: "reusd-re-protocol",
      depType: "collateral",
    }));
    expect(result.slices).toContainEqual(expect.objectContaining({
      sourceKey: "accountable:yuzu:deployment:morpho-usdc",
      name: "Morpho USDC",
      pct: 70,
      risk: "medium",
      coinId: "usdc-circle",
      depType: "collateral",
    }));
    expect(validateAccountable(result, Date.UTC(2026, 5, 20, 10) / 1000).valid).toBe(true);
  });

  it("omits the current signed Yuzu USDG loop bucket without inflating reserve composition", async () => {

    const result = await runReservePayload(config, 1.083117, "2026-08-27T00:00:00.000Z", {
        exposure_split: {
          "[Global_Dollar]_USDG_Loop": { "": -15725261.164036 },
          Liquidity_Buffer: { "": 100_000_000 },
        },
      });

    expect(result.slices).toEqual([
      { sourceKey: "accountable:yuzu:deployment:liquidity-buffer", name: "Liquidity buffer", pct: 100, risk: "low", coinId: "usdt-tether", depType: "collateral" },
    ]);
    expect(result.slices).not.toContainEqual(expect.objectContaining({
      name: "Global Dollar USDG loop",
    }));
    expect(result.warnings?.map((warning) => warning.code)).toEqual([
      "signed-negative-bucket",
    ]);
    expect(result.metadata).toMatchObject({
      bucket: "exposure_split",
      breakdownCount: 2,
      mappedBucketCount: 1,
      collateralization: 1.083117,
      reportedCollateralizationRatio: 1.083117,
      signedBucketCount: 1,
      signedBucketNames: ["[Global_Dollar]_USDG_Loop"],
      signedBucketValue: -15725261.164036,
    });
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
  });

  it("reconciles a timestamped Yuzu exposure split against the nearest contemporaneous timeline total", async () => {

    const result = await runReservePayload(config, 1.088759, "1787848065315", {
        total_reserves: { value: 65_497_754.94, name: "Total Backing Assets" },
        total_supply: { value: 60_158_172.36, name: "Total TVL" },
        exposure_split_ts: "2026.08.24 07:31:16 UTC",
        exposure_split: {
          "[Global_Dollar]_USDG_Loop": { "": -15_725_261.164036 },
          Liquidity_Buffer: { "": 79_252_583.394036 },
        },
        timeline: [
          { ts: "not-a-timestamp", reserves: 1 },
          { ts: "1787503607271", reserves: 65_611_285.55 },
          { ts: "1787600794262", reserves: 63_527_322.23 },
          { ts: "1787633192787", reserves: 63_507_487.14 },
        ],
      });

    expect(result.metadata).toMatchObject({
      sourceTimestamp: 1_787_556_676,
      dashboardTimestamp: "1787848065315",
      totalReserves: 65_497_754.94,
      supplyUsd: 60_158_172.36,
      collateralizationBasis: "gross",
      exposureSplitTimestamp: "2026.08.24 07:31:16 UTC",
      exposureSplitTimelineTimestamp: 1_787_600_794,
      exposureSplitTimelineTotalReserves: 63_527_322.23,
    });
    expect(result.slices).toEqual([
      { sourceKey: "accountable:yuzu:deployment:liquidity-buffer", name: "Liquidity buffer", pct: 100, risk: "low", coinId: "usdt-tether", depType: "collateral" },
    ]);
    expect(result.warnings?.map((warning) => warning.code)).toEqual(["signed-negative-bucket"]);
  });

  it("degrades the current signed Yuzu exposure split whose net exceeds the reserve total instead of failing the snapshot", async () => {

    // Captured 2026-09-11 from https://cache.accountable.capital/dashboard/yuzu: every
    // exposure_split bucket now wraps its value in an empty-key object, and the Pendle PT loop
    // buckets are signed.
    const result = await runAccountablePayload(config, YUZU_SIGNED_EXPOSURE_CAPTURE);

    expect(result.warnings?.map((warning) => warning.code)).toEqual(["signed-negative-bucket"]);
    expect(result.warnings?.[0]?.message).toContain(
      "signed total is 3449533.41 USD above the reconciled reserve total",
    );
    expect(result.warnings?.[0]?.effect).toBe("degraded");
    expect(result.metadata).toMatchObject({
      bucket: "exposure_split",
      breakdownCount: 23,
      mappedBucketCount: 20,
      signedBucketCount: 3,
      signedBucketNames: [
        "[Ethena]_sUSDe_Pendle_PT_Loop",
        "[Sky]_sUSDS_Loop",
        "[Strata]_srUSDe_Pendle_PT_Loop",
      ],
    });
    expect(result.metadata?.signedBucketTotalResidual).toBeCloseTo(3_449_533.411, 2);
    expect(result.slices.map((slice) => slice.name)).not.toContain("Strata srUSDe Pendle PT loop");
    expect(result.slices.every((slice) => slice.pct > 0)).toBe(true);
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100, 1);
  });

  it("uses exposure_split_ts, not the newer dashboard envelope timestamp, for Yuzu freshness", async () => {
    const result = await runAccountablePayload(config, makeTimestampedYuzuPayload());

    expect(result.metadata).toMatchObject({
      sourceTimestamp: 1_787_556_676,
      freshnessMode: "verified",
      dashboardTimestamp: "1787848065315",
    });
  });

  it("admits Yuzu's periodic exposure snapshot inside the 14-day Accountable ceiling and degrades it beyond", async () => {
    const result = await runAccountablePayload(config, makeTimestampedYuzuPayload());
    const sourceTimestamp = result.metadata?.sourceTimestamp as number;
    const adapter = getReserveAdapter("accountable") ?? undefined;
    const warningCodesAtAge = (ageSec: number) => validateAdapterOutput(result, {
      adapter,
      now: sourceTimestamp + ageSec,
      ...(config.scoring?.maxSourceAgeSec == null ? {} : { maxSourceAgeSec: config.scoring.maxSourceAgeSec }),
    }).warnings.map((warning) => warning.code);

    // Observed republication gaps reached ~10.4 and ~12 days in 2026-09.
    expect(warningCodesAtAge(12 * 86_400)).not.toContain("stale-source-data");
    expect(warningCodesAtAge(14 * 86_400 + 1)).toContain("stale-source-data");
  });

  it("keeps every live-dashboard Accountable feed on the 3-day budget below the adapter ceiling", () => {
    const adapterCap = getReserveAdapter("accountable")?.validation?.maxSourceAgeSec ?? Infinity;
    const widened = adapterCoins("accountable")
      .filter((coin) => (coin.liveReservesConfig?.params as { bucket?: string } | undefined)?.bucket !== "exposure_split")
      .filter((coin) => Math.min(coin.liveReservesConfig?.scoring?.maxSourceAgeSec ?? Infinity, adapterCap)
        > DASHBOARD_SOURCE_MAX_AGE_SEC)
      .map((coin) => coin.id);
    expect(widened).toEqual([]);
  });

  it("bounds Yuzu residual admission while preserving signed-book rejection", async () => {

    await expect(runAccountablePayload(config, makeTimestampedYuzuPayload({
      total_reserves: 63_527_322.23,
      total_supply: 63_527_322.23,
      exposure_split: {
        "[Global_Dollar]_USDG_Loop": { "": -15_725_261.164036 },
        Liquidity_Buffer: { "": 79_252_583.394036 },
      },
      timeline: [{ ts: "1787600794262", reserves: 65_000_000 }],
    }))).rejects.toThrow(
      /Accountable exposure_split bucket total 63527322\.23 does not match total_reserves 65000000/,
    );
    for (const [band, value, admitted, total = 1000, extra = 0, gap = total - value - extra] of [
      [0.02, 980, true], [0.02, 987, true], [0.02, 979.999, false], [undefined, 980, false], [0.02, 1021, false],
      [0.02, 940, true, 1000, 40], [0.02, 46060000.98, true, 47000001, 0, 940000.02], [0.02, 46059999.99, false, 47000000, 0.009999999],
    ] as const) {
      const run = () => runAccountablePayload({ ...config, params: { ...config.params, maxUnattributedResidualShare: band } }, makeTimestampedYuzuPayload({
        total_reserves: total, total_supply: total,
        exposure_split: { Liquidity_Buffer: value, ...(extra ? { Unmapped: extra } : {}) },
        timeline: [
          { ts: String((1_787_556_676 - 3600) * 1000), reserves: total * 1.1 },
          { ts: String((1_787_556_676 + 7200) * 1000), reserves: total },
        ],
      }));
      if (!admitted) { await expect(run()).rejects.toThrow(/bucket total .* does not match total_reserves/); continue; }
      const result = await run();
      expect(result.slices).toEqual([
        expect.objectContaining({ name: "Liquidity buffer", pct: value / total * 100, risk: "low" }),
        ...(extra ? [{ name: "Unknown / unmapped Accountable buckets", pct: extra / total * 100, risk: "high" }] : []),
        { name: "Unattributed backing", pct: gap / total * 100, risk: "very-high", unclassifiedResidual: true, residualReason: "insufficient-evidence" },
      ]);
      expect(result.warnings).toEqual([...(extra ? [expect.objectContaining({ code: "unmapped-bucket", effect: "degraded" })] : []), { code: "exposure-split-undercovered", message: expect.stringContaining(String(gap / total)), severity: "warning", effect: "degraded" }]);
      expect(result.metadata).toMatchObject({ unattributedBackingUsd: gap, unattributedBackingShare: gap / total, unknownExposurePct: (extra + gap) / total * 100 });
    }
  });

  it("accepts a Yuzu exposure split that matches either dated timeline bracket", async () => {
    // 2026-10-24 production shape: the nearer prior point misses by 1.25%, the
    // following dated point reconciles within 1%.
    const result = await runAccountablePayload(config, makeTimestampedYuzuPayload({
      total_reserves: 63_674_602.15,
      total_supply: 63_674_602.15,
      exposure_split: { Liquidity_Buffer: { "": 63_184_121.16 } },
      timeline: [
        { ts: String((1_787_556_676 - 5 * 3_600) * 1_000), reserves: 63_987_343.32 },
        { ts: String((1_787_556_676 + 7 * 3_600) * 1_000), reserves: 63_618_809.65 },
        { ts: "1787848065315", reserves: 63_674_602.15 },
      ],
    }));
    expect(result.metadata).toMatchObject({
      exposureSplitTimelineTimestamp: 1_787_556_676 + 7 * 3_600,
      exposureSplitTimelineTotalReserves: 63_618_809.65,
    });
  });

  it("never reconciles a Yuzu exposure split against the moving live timeline point", async () => {
    const live = { ts: "1787848065315", reserves: 1_000 };
    await expect(runAccountablePayload(config, makeTimestampedYuzuPayload({
      timeline: [{ ts: "1787600794262", reserves: 1_100 }, live],
    }))).rejects.toThrow(/bucket total 1000 does not match total_reserves 1100/);
    await expect(runAccountablePayload(config, makeTimestampedYuzuPayload({
      exposure_split_ts: "2026.08.27 16:27:45 UTC",
      timeline: [live],
    }))).rejects.toThrow(/no valid timeline reserve total/);
  });

  it("still fails a frozen Yuzu exposure split that misses both dated brackets", async () => {
    // 2026-10-12..10-19 production gap: split frozen at $58.36M vs ~$66.26M.
    await expect(runAccountablePayload(config, makeTimestampedYuzuPayload({
      total_reserves: 66_260_883.04,
      total_supply: 66_260_883.04,
      exposure_split: { Liquidity_Buffer: { "": 58_358_752.76 } },
      timeline: [
        { ts: String((1_787_556_676 - 3_600) * 1_000), reserves: 66_229_989.22 },
        { ts: String((1_787_556_676 + 3_600) * 1_000), reserves: 66_260_883.04 },
      ],
    }))).rejects.toThrow(/bucket total 58358752\.76 does not match total_reserves 66229989\.22/);
  });

  it("fails closed when a timestamped Yuzu exposure split has no valid timeline reserve total", async () => {

    await expect(runAccountablePayload(config, makeTimestampedYuzuPayload({
      timeline: [
        { ts: "not-a-timestamp", reserves: 1_000 },
        { ts: "1787600794262", reserves: 0 },
      ],
    }))).rejects.toThrow(/no valid timeline reserve total/);
  });

  it("fails closed when the nearest Yuzu timeline reserve total is more than 24 hours away", async () => {

    await expect(runAccountablePayload(config, makeTimestampedYuzuPayload({
      timeline: [{ ts: "1787466675000", reserves: 1_000 }],
    }))).rejects.toThrow(/no contemporaneous timeline reserve total/);
  });

  it("rejects the partial signed Yuzu exposure split when it does not reconcile to total reserves", async () => {
    expect(config.params).not.toHaveProperty("skipTotalReservesValidation");

    await expect(runReservePayload(config, 1.06701, "1781945117382", {
        interval: "live",
        verifiability: "100",
        total_reserves: {
          value_rwa: 5_753_096.84,
          name: "Total Backing Assets",
          value: 44_273_802.48,
        },
        exposure_split: {
          "[Securitize]_VBILL_Loop": { "": 123_923.977512 },
          "[Superstate]_USTB_Loop": { "": 4_458_036.0056144 },
          "[Ethena]_USDe_Loop": { "": 4_801_152.47906593 },
          "[Ethena]_USDe": { "": 0.0000000952939047370631 },
          "[Strata]_srUSDe_Pendle_PT_Loop": { "": -1_500_946.168294 },
          "[Maple]_syrupUSDT_Loop": { "": 6_580_976.92964618 },
          "Liquidity_Buffer": { "": 1_050_466.213873575 },
          "[Paypal]_PYUSD_Loop": { "": 8_563_449.832375925 },
          "[Ethena]_sUSDe_Loop": { "": 11_062_254.975953272 },
          "[Aave]_USDT": { "": 491_369.244057127 },
          "[Maple]_syrupUSDC_Loop": { "": 1_378_418.93199401 },
          "[Aave]_RLUSD": { "": 62.3113133180608 },
          "Rest_of_Assets": { "": 870_168.7445106531 },
          "[Yuzu]_yzPRIME": { "": 3_016_917.24160501 },
        },
      })).rejects.toThrow(
      /Accountable exposure_split bucket total .* does not match total_reserves 44273802\.48/,
    );
  });

  it("maps the current Neutrl Accountable type_split buckets including JLP and Protocol Owned Liquidity without unknown exposure warnings", async () => {
    const config = NEUTRL_ACCOUNTABLE_TEST_CONFIG;

    // Latest verifiable Neutrl type_split snapshot: 2026-08-13T11:02:37.520Z.
    const result = await runAccountablePayload(config, NEUTRL_TYPE_SPLIT_CAPTURE);

    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      bucket: "type_split",
      breakdownCount: 6,
      mappedBucketCount: 6,
    });
    expect(result.metadata?.unknownBucketCount).toBeUndefined();
    expect(result.metadata?.unknownExposurePct).toBeUndefined();
    expect(result.slices).toContainEqual(expect.objectContaining({
      name: "JLP (Jupiter Perps LP token)",
      risk: "high",
    }));
    expect(result.slices).toContainEqual(expect.objectContaining({
      name: "Protocol Owned Liquidity",
      risk: "high",
    }));
    expect(validateAccountable(result, Date.UTC(2026, 7, 13, 12) / 1000).valid).toBe(true);
  });

  it.each([0, 8.2])("keeps XSY location-only buckets conservative with Hyperevm at %s", async (value) => {
    const config = utyxsy.liveReservesConfig as LiveReservesConfig;
    const params = utyxsy.liveReservesConfig.params;
    const historical = value > 0 ? { ...config, params: {
      ...params,
      riskMap: { ...params.riskMap, Hyperevm: "high" },
      sourceKeyMap: { ...params.sourceKeyMap, Hyperevm: "accountable:xsy:deployment:hyperevm" },
    } } : config;

    const result = await runReservePayload(historical, 1.03, "1781945117382", {
        reserves_split: [
          reserveBucket("Avalanche", 35_000_000),
          reserveBucket("Copper", 5_000_000),
          reserveBucket("Katana", 3_000_000),
          reserveBucket("Ethereum", 2_000_000),
          reserveBucket("Base", 1_500_000),
          reserveBucket("Plasma", 900_000),
          reserveBucket("Arbitrum", 800_000),
          reserveBucket("Monad", 700_000),
          reserveBucket("Bybit", 600_000),
          reserveBucket("Bnb_smartchain", 12.5),
          reserveBucket("Hyperevm", value),
          reserveBucket("Hyperliquid", 4.1),
          reserveBucket("Megaeth", 1.9),
          reserveBucket("Sei", 0.1),
        ],
      });

    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      bucket: "reserves_split",
      breakdownCount: 14,
      mappedBucketCount: value > 0 ? 14 : 13,
    });
    expect(result.metadata?.unknownBucketCount).toBeUndefined();
    expect(result.metadata?.unknownExposurePct).toBeUndefined();
    expect(result.slices.every((slice) => slice.risk === "high")).toBe(true);
    expect(validateAccountable(result, Date.UTC(2026, 5, 20, 10) / 1000).valid).toBe(true);
  });

  it("maps the root-level assetBreakdown layout into reserve slices", () => {
    const result = adaptAccountableDashboard(
      TORI_ASSET_BREAKDOWN_CAPTURE,
      {
        layout: "asset-breakdown",
        riskMap: {
          "Money Markets": "medium",
          "Cash & Equivalents": "medium",
          "Delta-Neutral Futures Arbitrage": "high",
          "On-chain Buffer": "low",
        },
        renameMap: {
          "Money Markets": "Hedged money-market positions at undisclosed custodians (asset-manager mandate)",
          "Delta-Neutral Futures Arbitrage": "Delta-neutral futures arbitrage and calendar-spread positions",
          "Cash & Equivalents": "Cash and equivalents held as FX collateral at investment banks and exchange venues",
          "On-chain Buffer": "On-chain stablecoin buffer in the minting custodian wallet",
        },
      },
    );

    expect(result.slices).toEqual([
      { name: "Hedged money-market positions at undisclosed custodians (asset-manager mandate)", pct: expect.closeTo(61.64721789524519, 8), risk: "medium" },
      { name: "Delta-neutral futures arbitrage and calendar-spread positions", pct: expect.closeTo(26.74949300171463, 8), risk: "high" },
      { name: "Cash and equivalents held as FX collateral at investment banks and exchange venues", pct: expect.closeTo(10.085823858305902, 8), risk: "medium" },
      { name: "On-chain stablecoin buffer in the minting custodian wallet", pct: expect.closeTo(1.5174652447342842, 8), risk: "low" },
    ]);
    expect(result.metadata).toMatchObject({
      bucket: "asset-breakdown",
      layout: "asset-breakdown",
      breakdownCount: 4,
      mappedBucketCount: 4,
      totalReserves: 67_390_916.86,
      sourceTimestamp: 1_788_968_760,
      freshnessMode: "verified",
    });
    expect(result.metadata?.unknownExposurePct).toBeUndefined();
    expect(result.warnings).toBeUndefined();
  });

  it("replays Tori nested holdings without losing the idle buffer or dust", () => {
    const result = adaptAccountableDashboard(toriCapture, toriParams);
    const usdc = result.slices.filter((slice) => slice.coinId === "usdc-circle");
    expect(usdc.map((slice) => slice.sourceKey).sort()).toEqual([
      "accountable:tori:ethereum:usdc", "accountable:tori:ethereum:usdc-morpho",
    ]);
    expect(usdc.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(14.59744500315145, 10);
    expect(result.slices.find((slice) => slice.coinId === "usdt-tether")?.pct).toBeCloseTo(0.13569110007170007, 10);
    for (const slice of result.slices.filter((slice) => slice.coinId)) expect(slice.depType).toBe("collateral");
    const dust = result.slices.find((slice) => slice.sourceKey === "accountable:tori:base:usdc-morpho-unverified")!;
    expect(dust.pct).toBeGreaterThan(0);
    expect(dust.coinId).toBeUndefined();
    expect(result.slices.find((slice) => slice.sourceKey === "accountable:tori:ethereum:ausd-unverified")?.coinId).toBeUndefined();
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100, 10);
  });

  it("allows only Tori's explicitly private zero when the other mapped values reconcile to the cent", () => {
    const bucket = "Delta-Neutral Equity Arbitrage";
    const payload = dashboardPayload({
      ts: "2026-11-28T18:00:00Z", collateralization: 1,
      assetBreakdown: { [bucket]: { [bucket]: { status: "private", value: 0 } }, "Money Markets": 73_811_335.88 },
      reserves: { total_reserves: 73_811_335.88, total_supply: 73_811_335.88 },
    });
    const result = adaptAccountableDashboard(payload, toriParams, "trusd-tori");
    expect(result.metadata?.privateZeroMappedBucket).toBe(bucket);
    expect(result.slices).toHaveLength(1);
    expect(() => adaptAccountableDashboard(payload, toriParams, "other-coin")).toThrow("mapped bucket has zero value");
    payload.data.reserves.total_reserves += 0.02;
    expect(() => adaptAccountableDashboard(payload, toriParams, "trusd-tori")).toThrow("mapped bucket has zero value");
    payload.data.reserves.total_reserves = 73_811_345.88;
    payload.data.assetBreakdown[bucket][bucket].value = 10;
    expect(adaptAccountableDashboard(payload, toriParams, "trusd-tori").slices).toHaveLength(2);
  });

  it("maps the Monad AUSD/Morpho leaf instead of publishing the raw chain path", () => {
    for (const label of ["AUSD - Morpho", "AUSD - Morpho (Tori token collateral)"]) {
      const capture = structuredClone(toriCapture);
      const monadUsd = 2_306_059.568;
      const onChain = capture.data.assetBreakdown["On-chain Liquidity"] as Record<string, unknown>;
      onChain.Monad = monadUsd;
      (capture.data.reserves.nested_split as Record<string, Record<string, unknown>>).Monad = {
        [label]: monadUsd,
      };
      (capture.data.reserves.total_reserves as { value: number }).value += monadUsd;
      (capture.data.reserves.total_supply as { value: number }).value += monadUsd;
      capture.data.collateralization = 1.007476;

      const result = adaptAccountableDashboard(capture, toriParams);
      const slice = result.slices.find((row) => row.sourceKey === "accountable:tori:monad:ausd-morpho-unverified");
      expect(slice).toMatchObject({
        name: "AUSD supplied to Morpho on Monad (Tori token collateral)",
        risk: "high",
        coinId: "ausd-agora",
        depType: "collateral",
      });
      expect(result.slices.filter((row) => row.sourceKey === slice?.sourceKey)).toHaveLength(1);
      expect(slice?.pct).toBeCloseTo(monadUsd / 80_791_901.218 * 100, 8);
      expect(result.metadata?.unknownBucketCount).toBeUndefined();
      expect(result.slices.reduce((sum, row) => sum + row.pct, 0)).toBeCloseTo(100, 10);
    }
  });

  it("rejects missing or inconsistent nested constituents instead of restoring an aggregate link", () => {
    const missing = structuredClone(toriCapture);
    delete (missing.data.reserves.nested_split as Record<string, unknown>).Ethereum;
    expect(() => adaptAccountableDashboard(missing, toriParams)).toThrow("nested holdings unavailable");
    const inconsistent = structuredClone(toriCapture);
    inconsistent.data.reserves.nested_split.Ethereum.USDC += 1;
    expect(() => adaptAccountableDashboard(inconsistent, toriParams)).toThrow("nested holdings do not reconcile");
  });

  it("preserves large-parent constituents within relative rounding tolerance and rejects larger drift", () => {
    const payload = dashboardPayload({
      collateralization: 1,
      ts: "1790752560155",
      reserves: {
        total_reserves: 1_000_000_000,
        total_supply: 1_000_000_000,
        nested_split: { Liquidity: { USDC: 600_000_000.125, ETH: 400_000_000 } },
      },
      assetBreakdown: { Liquidity: 1_000_000_000 },
    });
    const params = {
      layout: "asset-breakdown" as const,
      riskMap: { "Liquidity/USDC": "low" as const, "Liquidity/ETH": "high" as const },
      sourceKeyMap: { "Liquidity/USDC": "accountable:liquidity:usdc", "Liquidity/ETH": "accountable:liquidity:eth" },
      coinIdMap: { "Liquidity/USDC": "usdc-circle" },
      depTypeMap: { "Liquidity/USDC": "collateral" as const },
    };
    const result = adaptAccountableDashboard(payload, params);
    expect(result.slices.find((slice) => slice.coinId === "usdc-circle")?.pct)
      .toBeCloseTo(600_000_000.125 / 1_000_000_000.125 * 100, 10);
    expect(result.slices.find((slice) => slice.sourceKey === "accountable:liquidity:eth")?.pct)
      .toBeCloseTo(400_000_000 / 1_000_000_000.125 * 100, 10);
    payload.data.reserves.nested_split.Liquidity.USDC += 2;
    expect(() => adaptAccountableDashboard(payload, params)).toThrow("nested holdings do not reconcile");
  });

  it("preserves a new unreviewed nested holding without inferring its token identity", () => {
    const changed = structuredClone(toriCapture);
    const ethereum = changed.data.reserves.nested_split.Ethereum as Record<string, number>;
    ethereum["NEW USD"] = 100;
    ethereum.USDC -= 100;
    const result = adaptAccountableDashboard(changed, toriParams);
    const unreviewed = result.slices.find((slice) => slice.name.endsWith("/NEW USD"))!;
    expect(unreviewed.pct).toBeCloseTo(100 / 78485841.65 * 100, 10);
    expect(unreviewed.coinId).toBeUndefined();
    expect(unreviewed.sourceKey).toMatch(/^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._:/-]*$/);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "unmapped-nested-holding", effect: "info" }));
  });

  it("records unknownExposurePct for unmapped asset-breakdown categories", () => {
    const result = adaptAccountableDashboard(
      dashboardPayload({
        collateralization: 1.01,
        ts: "1788968760934",
        reserves: {
          total_reserves: { value: 100 },
          total_supply: { value: 99 },
        },
        assetBreakdown: {
          "Money Markets": { "Money Market Instruments": { value: 70 } },
          "Undisclosed Custodian Strategy": { "Custodian Positions": { value: 30 } },
        },
      }),
      {
        layout: "asset-breakdown",
        riskMap: { "Money Markets": "medium" },
      },
    );

    expect(result.slices).toEqual([
      { name: "Money Markets", pct: 70, risk: "medium" },
      { name: "Unknown / unmapped Accountable buckets", pct: 30, risk: "high" },
    ]);
    expect(result.metadata).toMatchObject({
      bucket: "asset-breakdown",
      layout: "asset-breakdown",
      unknownBucketCount: 1,
      unknownExposurePct: 30,
    });
    expect(result.warnings?.[0]).toMatchObject({
      code: "unmapped-bucket",
      effect: "degraded",
    });
  });
});


describe("adaptAccountableDashboard collateralization reconciliation", () => {
  const adaptCashDashboard = (payload: Parameters<typeof adaptAccountableDashboard>[0]) =>
    adaptAccountableDashboard(payload, { bucket: "reserves_split", riskMap: { "Cash & Equivalents": "very-low" } });

  const cashData = makeTimestampedYuzuPayload({ reserves_split: [reserveBucket("Cash & Equivalents", 1_000)] });

  it("reconciles the contradicted Apyx snapshot to a net-of-protocol-owned denominator", () => {
    const result = adaptAccountableDashboard({ ...APYX_2026_07_27_PAYLOAD }, { ...APYX_RESERVE_PARAMS });

    expect(308_600_110.7 / 327_073_514.82).toBeCloseTo(0.943519, 6);
    expect(result.metadata?.collateralizationBasis).toBe("net-of-protocol-owned");
    expect(result.metadata?.collateralizationReconciliation).toMatchObject({
      basis: "net-of-protocol-owned",
      reportedRatio: 0.922477,
      supplyUsd: 327_073_514.82,
      totalReservesUsd: 308_600_110.7,
      protocolOwnedUsd: 88_777_862.88,
    });

    const reconciliation = result.metadata?.collateralizationReconciliation as {
      grossRatio: number;
      netRatio: number;
    };
    expect(reconciliation.grossRatio).toBeCloseTo(0.9435191072, 9);
    expect(reconciliation.netRatio).toBeCloseTo(0.922477, 6);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(reconciliation.netRatio, 12);
    expect(result.metadata?.reportedCollateralizationRatio).toBeUndefined();
    expect(result.metadata?.supplyUsd).toBe(327_073_514.82);
    expect(result.metadata?.protocolOwnedUsd).toBe(88_777_862.88);
  });

  it("states the denominator basis on the undercollateralization warning and flags protocol-owned reserves", () => {
    const result = adaptAccountableDashboard({ ...APYX_2026_07_27_PAYLOAD }, { ...APYX_RESERVE_PARAMS });

    expect(result.warnings?.map((warning) => warning.code).sort()).toEqual([
      "protocol-owned-bucket",
      "reserve-undercollateralized",
    ]);
    expect(result.warnings).toContainEqual({
      code: "reserve-undercollateralized",
      message:
        "Accountable dashboard reports 92.25% collateralization net of protocol-owned reserves (gross reserves/supply 94.35%)",
      severity: "warning",
      effect: "degraded",
    });

    const protocolOwned = result.warnings?.find((warning) => warning.code === "protocol-owned-bucket");
    expect(protocolOwned).toMatchObject({ severity: "warning", effect: "degraded" });
    expect(protocolOwned?.message).toContain("not itemized third-party backing");
    expect(result.metadata?.protocolOwnedPctOfReserves).toBeCloseTo(28.77, 2);
  });

  it("keeps the gross basis for feeds that report gross collateralization despite publishing protocol-owned liquidity", () => {
    // Verbatim Neutrl dashboard scalars: pol is published, but collateralization is the gross ratio.
    const result = adaptAccountableDashboard(
      dashboardPayload({
        collateralization: 1.033906,
        ts: "1785450200998",
        reserves: {
          total_reserves: { name: "Total Reserves", value: 60_607_322.11 },
          total_supply: { name: "Total Supply", value: 58_619_735.19 },
          pol: 1_996_688.4539363272,
          type_split: { Stablecoin: 60_607_322.11 },
        },
      }),
      { bucket: "type_split", riskMap: { Stablecoin: "very-low" } },
    );

    expect(result.metadata?.collateralizationBasis).toBe("gross");
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(60_607_322.11 / 58_619_735.19, 12);
    expect(result.warnings?.map((warning) => warning.code)).toEqual(["protocol-owned-bucket"]);
    expect(result.metadata?.collateralizationReconciliation).toMatchObject({
      basis: "gross",
      netRatio: expect.any(Number),
    });
  });

  it("fails closed with a degraded warning when the reported ratio matches no derivable denominator", () => {
    const result = adaptCashDashboard(dashboardPayload({ ...cashData, collateralization: 0.75, reserves: { ...cashData.reserves, inventory: 100, pol: 50 } }));

    expect(result.metadata?.collateralizationBasis).toBe("unreconciled");
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.metadata?.reportedCollateralizationRatio).toBe(0.75);
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "collateralization-unreconciled",
      effect: "degraded",
    }));
    expect(result.warnings?.some((warning) => warning.code === "reserve-undercollateralized")).toBe(false);
  });

  it("leaves the basis underived when the feed publishes no total_supply", () => {
    const result = adaptCashDashboard(dashboardPayload({ ...cashData, collateralization: 0.9, reserves: { ...cashData.reserves, total_supply: undefined } }));

    expect(result.metadata?.collateralizationBasis).toBe("underived");
    expect(result.metadata?.supplyUsd).toBeUndefined();
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.metadata?.reportedCollateralizationRatio).toBe(0.9);
    expect(result.warnings).toBeUndefined();
  });

  it("rejects a malformed total_supply instead of silently dropping the denominator", () => {
    expect(() =>
      adaptCashDashboard(dashboardPayload({ ...cashData, reserves: { ...cashData.reserves, total_supply: { name: "Total Supply", value: "n/a" } } })),
    ).toThrow(/total_supply has invalid value/);
  });
});


describe("Apyx reviewed external-reserve guards", () => {
  const params = { bucket: "reserves_split", accountingMode: "apyx-net-external-reserves", riskMap: { STRC: "high" } } as const;
  it.each(["missing", "duplicate", "negative", "scalar-drift", "gross-drift", "ratio-drift", "zero-claims"])("fails closed on %s", (kind) => {
    const p = makeApyxGuardPayload();
    if (kind === "missing") p.data.reserves.reserves_split.pop();
    if (kind === "duplicate") p.data.reserves.reserves_split.push({ name: "Inventory", value: 20 });
    if (kind === "negative") p.data.reserves.inventory = -1;
    if (kind === "scalar-drift") p.data.reserves.inventory = 25;
    if (kind === "gross-drift") p.data.reserves.total_reserves = 105;
    if (kind === "ratio-drift") p.data.collateralization = 0.9;
    if (kind === "zero-claims") p.data.reserves.total_supply = 30;
    expect(() => adaptAccountableDashboard(p, params)).toThrow(/Accountable/);
  });
  it("rejects overflowing nested source values", () => {
    const p = makeApyxGuardPayload();
    const reserves = { ...p.data.reserves, inventory: { first: 1e308, second: 1e308 } };
    expect(() => adaptAccountableDashboard({ ...p, data: { ...p.data, reserves } }, params)).toThrow(/self-claim Inventory/);
  });
  it("preserves genuine net coverage shortfalls", () => {
    const p = makeApyxGuardPayload(); p.data.reserves.total_supply = 110; p.data.collateralization = 70 / 80;
    const r = adaptAccountableDashboard(p, params);
    expect(r.warnings?.map((row) => row.code)).toEqual(["reserve-undercollateralized"]);
    expect(r.metadata?.selfIssuedAccounting).toMatchObject({ netExternalReservesUsd: 70, netRedeemableClaimsUsd: 80 });
  });
});
