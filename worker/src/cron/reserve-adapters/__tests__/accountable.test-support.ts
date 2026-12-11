import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { syncReserveCoin } from "../../sync-live-reserves-core";
import { breakerKeyForConfig, CONFIGURED_COINS } from "../../sync-live-reserves-shared";
import { accountableInstant } from "../../../lib/live-reserves/accountable-evidence";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { loadReserveSyncStateMap } from "../../../lib/live-reserves/store";
import { getReserveAdapter } from "../index";
import { installAdapterNetwork, runAdapter } from "./reserve-adapter.test-support";
import { expect } from "vitest";
import captures from "./fixtures/accountable-captures.json";

export function makeTimestampedYuzuPayload(reserves: Record<string, unknown> = {}) {
  return {
    collateralization: 1,
    ts: "1787848065315",
    reserves: {
      total_reserves: 1_000,
      total_supply: 1_000,
      exposure_split_ts: "2026.08.24 07:31:16 UTC",
      exposure_split: { Liquidity_Buffer: { "": 1_000 } },
      timeline: [{ ts: "1787600794262", reserves: 1_000 }],
      ...reserves,
    },
  };
}

export const USN_DEPLOYMENT_CAPTURE = captures.usnDeployment;
export const APYX_2026_07_27_PAYLOAD = captures.apyx20260727;
export const YUZU_SIGNED_EXPOSURE_CAPTURE = captures.yuzuSignedExposure;
export const NEUTRL_TYPE_SPLIT_CAPTURE = captures.neutrlTypeSplit;
export const TORI_ASSET_BREAKDOWN_CAPTURE = captures.toriAssetBreakdown;

export const ACCOUNTABLE_MAPPING_CASES = [
  {
    name: "type breakdown", total: 13_370_025.23, collateralization: 1.0595, ts: "1773304804848", bucket: "type",
    buckets: { "Liquid Bonds": 8_971_650.68, "Short Term Cash": 4_398_374.55 },
    params: { bucket: "type", riskMap: { "Liquid Bonds": "high", "Short Term Cash": "very-low" } },
    expected: [{ name: "Liquid Bonds", pct: expect.closeTo(67.10272064310831, 8), risk: "high" }, { name: "Short Term Cash", pct: expect.closeTo(32.89727935689169, 8), risk: "very-low" }],
  },
  {
    name: "reserves_split breakdown", total: 38_701_149.13, collateralization: 1.00007, ts: "1773337492853", bucket: "reserves_split",
    buckets: [{ name: "Copper", value: 28_058_537.09 }, { name: "Fireblocks", value: 9_964_626 }, { name: "Insurance Fund", value: 656_796.7 }, { name: "Insurance Fund Usage", value: 20_000 }, { name: "Binance", value: 1_181.38 }, { name: "Ethereum Chain", value: 7.96 }],
    params: { bucket: "reserves_split", riskMap: { Copper: "medium", Fireblocks: "medium", "Insurance Fund": "low", "Insurance Fund Usage": "very-high", Binance: "high" } },
    expected: [{ name: "Copper", pct: expect.closeTo(72.50052704055196, 8), risk: "medium" }, { name: "Fireblocks", pct: expect.closeTo(25.747623065475622, 8), risk: "medium" }, { name: "Insurance Fund", pct: expect.closeTo(1.697098703177447, 8), risk: "low" }, { name: "Insurance Fund Usage", pct: expect.closeTo(0.051678052072351974, 8), risk: "very-high" }, { name: "Binance", pct: expect.closeTo(0.003052570857861759, 8), risk: "high" }, { name: "Unknown / unmapped Accountable buckets", pct: expect.closeTo(0.000020567864724796086, 8), risk: "high" }],
  },
  {
    name: "deployment object buckets", total: 100, collateralization: 1.013, ts: "1773337732067", bucket: "deployment",
    buckets: { "Private Credit (Fasanara FTAC)": 60, "DeFi Lending": 20, "CLOs (JAAA)": 15, "Funding Rate (BTC)": 5 },
    params: { bucket: "deployment", riskMap: { "Private Credit (Fasanara FTAC)": "high", "DeFi Lending": "medium", "CLOs (JAAA)": "high", "Funding Rate (BTC)": "high" } },
    expected: [{ name: "Private Credit (Fasanara FTAC)", pct: 60, risk: "high" }, { name: "DeFi Lending", pct: 20, risk: "medium" }, { name: "CLOs (JAAA)", pct: 15, risk: "high" }, { name: "Funding Rate (BTC)", pct: 5, risk: "high" }],
  },
  {
    name: "type_split buckets and renameMap", total: 250, collateralization: 1.01, ts: "1773337561984", bucket: "type_split",
    buckets: { Stablecoin: 220, ETH: 10, "OTC Aggregate": 15, Other: 5 },
    params: { bucket: "type_split", riskMap: { Stablecoin: "low", ETH: "very-low", "OTC Aggregate": "high", Other: "high" }, renameMap: { Stablecoin: "Stablecoin reserves" } },
    expected: [{ name: "Stablecoin reserves", pct: 88, risk: "low" }, { name: "OTC Aggregate", pct: 6, risk: "high" }, { name: "ETH", pct: 4, risk: "very-low" }, { name: "Other", pct: 2, risk: "high" }],
  },
  {
    name: "single-pass renameMap", total: 100, collateralization: 1, ts: "1773304804848", bucket: "type",
    buckets: { A: 60, B: 40 },
    params: { bucket: "type", riskMap: { A: "low", B: "high" }, renameMap: { A: "B", B: "C" } },
    expected: [{ name: "B", pct: 60, risk: "low" }, { name: "C", pct: 40, risk: "high" }],
  },
  {
    name: "nested exposure_split values", total: 100, collateralization: 1.06, ts: "1773336724281", bucket: "exposure_split",
    buckets: { "[Ethena]_sUSDe_Loop": { "": 50 }, "[Maple]_syrupUSDT_Loop": { "": 30 }, "[Fluid]_fUSDT0": { "": 20 } },
    params: { bucket: "exposure_split", riskMap: { "[Ethena]_sUSDe_Loop": "high", "[Maple]_syrupUSDT_Loop": "high", "[Fluid]_fUSDT0": "low" }, renameMap: { "[Fluid]_fUSDT0": "Fluid fUSDT0" } },
    expected: [{ name: "[Ethena]_sUSDe_Loop", pct: 50, risk: "high" }, { name: "[Maple]_syrupUSDT_Loop", pct: 30, risk: "high" }, { name: "Fluid fUSDT0", pct: 20, risk: "low" }],
  },
  {
    name: "product-scoped protocol_split values", total: 6_289_790.44, collateralization: 1.002, ts: "1778509189684", bucket: "protocol_split",
    buckets: { hoUSDT: { hoUSDT: 3_676_711.58 }, USDT0: { USDT0: 25_184.45 }, USDC: { Morpho: 586_637.21 }, masterUSD: { masterUSD: 2_001_257.2 } },
    params: { bucket: "protocol_split", riskMap: { hoUSDT: "high", USDT0: "low", USDC: "medium", masterUSD: "high" }, coinIdMap: { hoUSDT: "usdt-tether", USDT0: "usdt-tether", USDC: "usdc-circle" }, depTypeMap: { hoUSDT: "wrapper", USDT0: "wrapper", USDC: "collateral" }, renameMap: { hoUSDT: "hoUSDT strategy exposure", USDT0: "USDT0 reserves", USDC: "Morpho USDC lending exposure", masterUSD: "masterUSD strategy exposure" } },
    expected: [{ name: "hoUSDT strategy exposure", pct: expect.closeTo(58.45523177716553, 8), risk: "high", coinId: "usdt-tether", depType: "wrapper" }, { name: "masterUSD strategy exposure", pct: expect.closeTo(31.817549711560815, 8), risk: "high" }, { name: "Morpho USDC lending exposure", pct: expect.closeTo(9.326816459086988, 8), risk: "medium", coinId: "usdc-circle", depType: "collateral" }, { name: "USDT0 reserves", pct: expect.closeTo(0.40040205218665437, 8), risk: "low", coinId: "usdt-tether", depType: "wrapper" }],
  },
] as const;
export const APYX_RESERVE_PARAMS = {
  bucket: "reserves_split",
  riskMap: { STRC: "high", "Cash & Equivalents": "very-low", "Protocol Owned Liquidity": "high", Inventory: "high", Other: "high" },
} as const;

export function makeApyxGuardPayload() {
  return {
    res: "ok",
    data: { collateralization: 1, ts: "1789502434250", reserves: {
      total_reserves: 100, total_supply: 100, inventory: 20, pol: 10,
      reserves_split: [{ name: "STRC", value: 70 }, { name: "Inventory", value: 20 }, { name: "Protocol Owned Liquidity", value: 10 }],
    } },
  };
}

// Production removed NUSD's live config after its endpoint stopped resolving.
// Keep this inline mapping fixture to exercise the reviewed historical
// Accountable shape without re-enabling that production feed.
export const NEUTRL_ACCOUNTABLE_TEST_CONFIG: LiveReservesConfig = {
  adapter: "accountable",
  version: 1,
  semantics: "protocol-reserve",
  breakerScope: "nusd-neutrl",
  display: { url: "https://accountable.neutrl.finance/", label: "Accountable Dashboard" },
  inputs: { primary: { kind: "http-json", url: "https://cache.accountable.capital/dashboard/neutrl" } },
  params: {
    bucket: "type_split",
    riskMap: {
      Stablecoin: "low", ETH: "very-low", "OTC Aggregate": "high", Other: "high", JLP: "high", "Protocol Owned Liquidity": "high",
    },
    renameMap: {
      Stablecoin: "Stablecoin reserves", ETH: "ETH collateral", "OTC Aggregate": "OTC aggregate positions", Other: "Other reserve assets",
      JLP: "JLP (Jupiter Perps LP token)",
    },
  },
};

export const dashboardPayload = <Data extends Record<string, unknown>>(data: Data) => ({ res: "ok" as const, data });

export async function runAccountablePayload(config: LiveReservesConfig, data: Record<string, unknown>) {
  const primary = config.inputs.primary;
  if (primary.kind !== "http-json") {
    throw new Error("expected Accountable primary input to be http-json");
  }

  const coin = { id: config.breakerScope ?? "accountable-test", symbol: "TEST", liveReservesConfig: config } as StablecoinMeta;
  const { result } = await runAdapter("accountable", coin, {
    nowSec: accountableInstant(data.ts) ?? undefined,
    network: { json: { [primary.url]: dashboardPayload(data) } },
  });
  return result;
}

export const datedSplit = (total: number, ts = 1_787_556_676) => ({
  exposure_split_ts: ts, timeline: [{ ts, reserves: total }],
});
export const reserveBucket = (name: string, value: number | string) => ({ name, value });

export const runReservePayload = (config: unknown, collateralization: number, ts: string, reserves: Record<string, unknown>) =>
  runAccountablePayload(config as LiveReservesConfig, { collateralization, ts, reserves });

export const fixtures = createLatestSchemaFixtureTracker();
export function openAccountableStore() {
  const { db, sqlite } = fixtures.open();
  const sync = async (id: string, data: Record<string, unknown>) => {
    const coin = CONFIGURED_COINS.find((c) => c.id === id)!;
    const cfg = coin.liveReservesConfig;
    if (cfg.inputs.primary.kind !== "http-json") throw new Error(id);
    installAdapterNetwork({ json: { [cfg.inputs.primary.url]: dashboardPayload(data) } });
    const signal = new AbortController().signal;
    return syncReserveCoin({
      db, coin, signal, adapter: getReserveAdapter("accountable"),
      runAdapter: (coin, config, adapter) => adapter.fetch(coin, config, signal),
      breakerCanFetch: new Map([[breakerKeyForConfig(cfg), true]]), d1FinalizeTimeoutMs: 30000,
      previousState: (await loadReserveSyncStateMap(db)).get(id) ?? null,
    });
  };
  const update = sqlite.prepare("UPDATE reserve_composition SET metadata = json_patch(metadata, ?) WHERE stablecoin_id = ?");
  const patch = (id: string, data: Record<string, unknown>) => update.run(JSON.stringify(data), id);
  return { db, sync, patch };
}

export const PARTIAL_SIGNED_YUZU = {
  interval: "live",
  verifiability: "100",
  ...datedSplit(44_273_802.48, 1_781_945_000),
  total_reserves: { value_rwa: 5_753_096.84, name: "Total Backing Assets", value: 44_273_802.48 },
  exposure_split: {
    "[Securitize]_VBILL_Loop": { "": 123_923.977512 }, "[Superstate]_USTB_Loop": { "": 4_458_036.0056144 },
    "[Ethena]_USDe_Loop": { "": 4_801_152.47906593 }, "[Ethena]_USDe": { "": 0.0000000952939047370631 },
    "[Strata]_srUSDe_Pendle_PT_Loop": { "": -1_500_946.168294 }, "[Maple]_syrupUSDT_Loop": { "": 6_580_976.92964618 },
    "Liquidity_Buffer": { "": 1_050_466.213873575 }, "[Paypal]_PYUSD_Loop": { "": 8_563_449.832375925 },
    "[Ethena]_sUSDe_Loop": { "": 11_062_254.975953272 }, "[Aave]_USDT": { "": 491_369.244057127 },
    "[Maple]_syrupUSDC_Loop": { "": 1_378_418.93199401 }, "[Aave]_RLUSD": { "": 62.3113133180608 },
    "Rest_of_Assets": { "": 870_168.7445106531 }, "[Yuzu]_yzPRIME": { "": 3_016_917.24160501 },
  },
};

export const APYX_SEPTEMBER_BOOK = {
  total_reserves: 307593129.35, total_supply: 307573514.82,
  inventory: 61062157.37285687, pol: 53894639.55179605,
  reserves_split: [
    reserveBucket("STRC", 167094567.4), reserveBucket("Inventory", 61062157.37),
    reserveBucket("Protocol Owned Liquidity", 53894639.55),
    reserveBucket("Cash & Equivalents", 25534632.39), reserveBucket("Other", 7132.64),
  ],
};

export const xsyBook = (Hyperevm: number) => ({
  total_reserves: 49_500_018.6 + Hyperevm,
  reserves_split: Object.entries({
    Avalanche: 35_000_000, Copper: 5_000_000, Katana: 3_000_000, Ethereum: 2_000_000, Base: 1_500_000,
    Plasma: 900_000, Arbitrum: 800_000, Monad: 700_000, Bybit: 600_000, Bnb_smartchain: 12.5,
    Hyperevm, Hyperliquid: 4.1, Megaeth: 1.9, Sei: 0.1,
  }).map(([name, value]) => reserveBucket(name, value)),
});
