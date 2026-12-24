import { describe, expect, it } from "vitest";
import { decodeFunctionData, encodeFunctionResult, parseAbi, toFunctionSelector } from "viem/utils";
import {
  expectedSlice,
  runAdapter,
  installAdapterNetwork,
  expectWarningEffect,
  type AdapterNetworkSpec,
  type AdapterRpcCall,
  type AdapterRpcValue,
} from "./reserve-adapter.test-support";

import * as crvUsdAdapter from "../crvusd";

const NO_LEND_OPERATOR = { mintedCrvUsd: 0, lentCrvUsd: 0, idleCrvUsd: 0, collateralUsd: 0, unattributedCrvUsd: 0 };
const adaptCrvUsd = (
  payload: Parameters<typeof crvUsdAdapter.adaptCrvUsd>[0],
  yieldBasis: Parameters<typeof crvUsdAdapter.adaptCrvUsd>[1],
) => crvUsdAdapter.adaptCrvUsd(payload, yieldBasis, NO_LEND_OPERATOR);
const adaptCrvUsdOnchain = (
  markets: Parameters<typeof crvUsdAdapter.adaptCrvUsdOnchain>[0],
  yieldBasis: Parameters<typeof crvUsdAdapter.adaptCrvUsdOnchain>[1],
) => crvUsdAdapter.adaptCrvUsdOnchain(markets, yieldBasis, NO_LEND_OPERATOR);

type TestHexAddress = `0x${string}`;

function curveMarket(symbol: string, collateral_amount_usd: number) {
  return { collateral_amount_usd, collateral_token: { symbol } };
}

const OBSERVED_EMPTY_YIELD_BASIS = { complete: true as const, markets: [], warnings: [] };

const BTC_ASSET = "0x00000000000000000000000000000000000000b0";
const BTC_LT = "0x00000000000000000000000000000000000000b1";
const ETH_ASSET = "0x00000000000000000000000000000000000000e0";
const ETH_LT = "0x00000000000000000000000000000000000000e1";
const LLAMMA_AMM = "0x00000000000000000000000000000000000000a1";
const LLAMMA_CONTROLLER = "0x00000000000000000000000000000000000000a2";
const CURVE_CONTROLLER_FACTORY = "0xC9332fdCB1C491Dcc683bAe86Fe3cb70360738BC";
const YIELD_BASIS_FACTORY = "0x370a449febb9411c95bf897021377fe0b7d100c0";
const CRVUSD = "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e";
const LEND_FACTORY = "0xd99391df68cdb38a89828a6d51f3976e3e76afff";
const LEND_OPERATOR = "0x21862ca8d044c104ac9eb728c86bc38b8625becd";
const LEND_VAULT = "0xc32b0cf36e06c790a568667a17de80cba95a5aad";
const LEND_CONTROLLER = "0x4f79fe450a2baf833e8f50340bd230f5a3ecafe9";
const LEND_AMM = "0x437722a015eefb96a6a2a882f3b27caf3c2bc41c";
const SREUSD = "0x557ab1e003951a73c12d16f0fea8490e39c33c35";
const CURVE_FACTORY_ABI = parseAbi([
  "function n_collaterals() view returns (uint256)",
  "function collaterals(uint256) view returns (address)",
  "function controllers(uint256) view returns (address)",
  "function amms(uint256) view returns (address)",
]);
const YIELD_BASIS_FACTORY_ABI = parseAbi([
  "function market_count() view returns (uint256)",
  "function markets(uint256) view returns (address asset_token, address cryptopool, address amm, address lt, address price_oracle, address virtual_pool, address staker)",
]);
const YIELD_BASIS_LT_ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function preview_emergency_withdraw(uint256 shares) view returns (uint256,int256)",
]);
const ERC20_ABI = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const CURVE_AMM_BANDS_ABI = parseAbi([
  "function bands_x(int256) view returns (uint256)",
  "function bands_y(int256) view returns (uint256)",
]);

const BANDS_Y_SELECTOR = toFunctionSelector("bands_y(int256)");
const BANDS_X_SELECTOR = toFunctionSelector("bands_x(int256)");

describe("adaptCrvUsd", () => {
  it("groups official Curve market data into Pharos reserve buckets", () => {
    const result = adaptCrvUsd({
      chains: {
        ethereum: {
          data: [
            curveMarket("WBTC", 700),
            curveMarket("tBTC", 100),
            curveMarket("weETH", 120),
            curveMarket("WETH", 80),
          ],
        },
      },
    }, OBSERVED_EMPTY_YIELD_BASIS);

    expect(result.slices).toEqual([
      expectedSlice("crvusd:btc", "Custodied BTC (ex: wBTC/cbBTC)", 70, "medium"),
      expectedSlice("crvusd:eth-lst", "wstETH / sfrxETH / weETH", 12, "low"),
      expectedSlice("crvusd:tbtc", "tBTC", 10, "medium"),
      expectedSlice("crvusd:eth", "ETH", 8, "very-low"),
    ]);
    expect(result.warnings).toEqual([]);
    expect(result.metadata).toMatchObject({
      marketCount: 4,
      activeMarketCount: 4,
      bucketCount: 4,
      freshnessMode: "unverified",
      details: {
        freshnessSource: "curve-market-api + yield-basis-onchain",
      },
    });
  });

  it("folds Yield Basis collateral into the same reserve buckets", () => {
    const result = adaptCrvUsd(
      {
        chains: {
          ethereum: {
            data: [
              curveMarket("WBTC", 100),
              curveMarket("WETH", 50),
            ],
          },
        },
      },
      { complete: true, warnings: [], markets: [
        { marketId: 3, symbol: "WBTC", usd: 200 },
        { marketId: 6, symbol: "WETH", usd: 100 },
      ] },
    );

    expect(result.slices).toEqual([
      expectedSlice("crvusd:btc", "Custodied BTC (ex: wBTC/cbBTC)", expect.closeTo(200 / 3, 8), "medium"),
      expectedSlice("crvusd:eth", "ETH", expect.closeTo(100 / 3, 8), "very-low"),
    ]);
    expect(result.metadata).toMatchObject({
      marketCount: 4,
      directMarketCount: 2,
      yieldBasisMarketCount: 2,
      directCollateralUsd: 150,
      yieldBasisCollateralUsd: 300,
      yieldBasisCollateralPct: 66.66666666666666,
    });
  });
  it("retains unknown collateral in the denominator and exposes its exact share", () => {
    const result = adaptCrvUsd({ chains: { ethereum: { data: [
      curveMarket("WBTC", 75),
      curveMarket("UNREVIEWED", 25),
    ] } } }, OBSERVED_EMPTY_YIELD_BASIS);
    expect(result.slices).toEqual([
      expectedSlice("crvusd:btc", "Custodied BTC (ex: wBTC/cbBTC)", 75, "medium"),
      expectedSlice("crvusd:unknown", "Other / unmapped collateral markets", 25, "high"),
    ]);
    expect(result.metadata).toMatchObject({ unknownExposurePct: 25, activeMarketCount: 2, directCollateralUsd: 100 });
    expect(result.warnings).toEqual([expect.objectContaining({ code: "unknown-market" })]);
  });

  it("publishes all-unknown positive exposure rather than an empty recognized basket", () => {
    const result = adaptCrvUsd({ chains: { ethereum: { data: [
      curveMarket("UNREVIEWED", 100),
    ] } } }, OBSERVED_EMPTY_YIELD_BASIS);
    expect(result.slices).toEqual([expectedSlice("crvusd:unknown", "Other / unmapped collateral markets", 100, "high")]);
    expect(result.metadata).toMatchObject({ unknownExposurePct: 100, activeMarketCount: 1 });
    expect(result.warnings).toEqual([expect.objectContaining({ code: "unknown-market" })]);
  });

  it("preserves observed zero markets without adding exposure or active counts", () => {
    const result = adaptCrvUsd({ chains: { ethereum: { data: [
      curveMarket("WBTC", 100),
      curveMarket("UNREVIEWED", 0),
    ] } } }, { complete: true, warnings: [], markets: [
      { marketId: 1, symbol: "WETH", usd: 100 },
      { marketId: 2, symbol: "UNREVIEWED", usd: 0 },
    ] });
    expect(result.slices).toEqual([
      expectedSlice("crvusd:btc", "Custodied BTC (ex: wBTC/cbBTC)", 50, "medium"),
      expectedSlice("crvusd:eth", "ETH", 50, "very-low"),
    ]);
    expect(result.metadata).toMatchObject({
      unknownExposurePct: 0, activeMarketCount: 2, directActiveMarketCount: 1,
      yieldBasisActiveMarketCount: 1, directCollateralUsd: 100, yieldBasisCollateralUsd: 100,
    });
    expect(result.warnings).toEqual([]);
  });

  it.each([
    { collateral_token: { symbol: "ETH" } },
    { collateral_amount_usd: NaN, collateral_token: { symbol: "ETH" } },
    { collateral_amount_usd: Infinity, collateral_token: { symbol: "ETH" } },
    { collateral_amount_usd: -1, collateral_token: { symbol: "ETH" } },
    { collateral_amount_usd: 100 },
    curveMarket(" ", 100),
  ])("withholds the whole HTTP book for an unreadable market %j", (market) => {
    const result = adaptCrvUsd({ chains: { ethereum: { data: [
      curveMarket("WBTC", 100), market,
    ] } } }, OBSERVED_EMPTY_YIELD_BASIS);
    expect(result.slices).toEqual([]);
    expectWarningEffect(result, "curve-markets-incomplete", "fatal");
    expect(result.metadata).not.toHaveProperty("yieldBasisCollateralUsd");
    expect(result.metadata).not.toHaveProperty("yieldBasisCollateralPct");
  });

  it.each([{}, { chains: { ethereum: {} } }])("rejects a missing HTTP census even with measured Yield Basis collateral", (payload) => {
    const result = adaptCrvUsd(payload, { complete: true, warnings: [], markets: [{ marketId: 0, symbol: "WBTC", usd: 100 }] });
    expect(result.slices).toEqual([]);
    expectWarningEffect(result, "curve-markets-incomplete", "fatal");
  });

  it.each([-50, NaN, Infinity])("refuses an invalid measured Yield Basis value %s", (usd) => {
    expect(() => adaptCrvUsd({ chains: { ethereum: { data: [
      curveMarket("WBTC", 100),
    ] } } }, { complete: true, warnings: [], markets: [{ marketId: 0, symbol: "WETH", usd }] }))
      .toThrow("crvusd-collateral-incomplete");
  });


  it("uses not-applicable freshness for direct LLAMMA onchain exposures", () => {
    const result = adaptCrvUsdOnchain(
      [
        {
          marketId: 0,
          symbol: "WBTC",
          collateralAddress: BTC_ASSET,
          ammAddress: LLAMMA_AMM,
          collateralUsd: 100,
          softLiquidatedCrvUsdUsd: 2,
          minBand: 0,
          maxBand: 1,
          bandCount: 2,
        },
      ],
      { complete: true, warnings: [], markets: [{ marketId: 1, symbol: "WETH", usd: 50 }] },
    );

    expect(result.slices).toEqual([
      expectedSlice("crvusd:btc", "Custodied BTC (ex: wBTC/cbBTC)", expect.closeTo(200 / 3, 8), "medium"),
      expectedSlice("crvusd:eth", "ETH", expect.closeTo(100 / 3, 8), "very-low"),
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      directCollateralUsd: 100,
      yieldBasisCollateralUsd: 50,
      softLiquidatedCrvUsdUsd: 2,
      bandReadCount: 2,
      details: {
        proofKind: "curve-llamma-direct-onchain",
      },
    });
  });

  it("does not infer redemption telemetry from LLAMMA inventory alone", () => {
    const result = adaptCrvUsdOnchain(
      [
        {
          marketId: 0,
          symbol: "WBTC",
          collateralAddress: BTC_ASSET,
          ammAddress: LLAMMA_AMM,
          collateralUsd: 100,
          softLiquidatedCrvUsdUsd: 25,
          minBand: 0,
          maxBand: 1,
          bandCount: 2,
        },
      ],
      { complete: true, warnings: [], markets: [] },
    );

    expect(result.metadata).toMatchObject({
      softLiquidatedCrvUsdUsd: 25,
      bandReadCount: 2,
    });
    expect(result.metadata?.redemption).toBeUndefined();
  });
});


const CRVUSD_COIN_ID = "crvusd-curve";
const CURVE_MARKETS_URL = "https://prices.curve.finance/v1/crvusd/markets";
const NOW_SEC = 1_800_000_000;
const DEFAULT_COLLATERAL_PRICES: Record<string, number> = {
  [BTC_ASSET.toLowerCase()]: 100,
  [ETH_ASSET.toLowerCase()]: 10,
};
const HTTP_CRVUSD_INPUTS = {
  inputs: { primary: { kind: "http-json", url: CURVE_MARKETS_URL } },
} as never;

function priceKey(address: string): string {
  return `ethereum:${address.toLowerCase()}`;
}

function priceUrl(keys: readonly string[]): string {
  return `https://coins.llama.fi/prices/current/${[...new Set(keys)].sort().join(",")}`;
}

function symbolResult(symbol: string): string {
  return encodeFunctionResult({ abi: ERC20_ABI, functionName: "symbol", result: symbol });
}

function yieldBasisMarketFor(marketId: number): {
  assetAddress: TestHexAddress;
  ltAddress: TestHexAddress;
} {
  return marketId === 0
    ? { assetAddress: BTC_ASSET, ltAddress: BTC_LT }
    : { assetAddress: ETH_ASSET, ltAddress: ETH_LT };
}

interface LlammaScenario {
  marketCount?: number;
  collateralByIndex?: Readonly<Record<number, TestHexAddress>>;
  bandRange?: { min?: number; max?: number };
  activeBand?: number;
  bandY?: bigint | ((band: number) => bigint);
  bandX?: bigint | ((band: number) => bigint);
}

function bandAnswer(value: bigint | ((band: number) => bigint) | undefined, fallback: bigint) {
  if (typeof value !== "function") return value ?? fallback;
  return (call: AdapterRpcCall) => {
    const decoded = decodeFunctionData({ abi: CURVE_AMM_BANDS_ABI, data: call.data as `0x${string}` });
    return value(Number(decoded.args[0]));
  };
}

function bandOf(call: AdapterRpcCall): number {
  return Number(decodeFunctionData({ abi: CURVE_AMM_BANDS_ABI, data: call.data as `0x${string}` }).args[0]);
}

interface YieldBasisScenario {
  marketCount?: number;
  /** Answer market_count() with a failed call. */
  failMarketCount?: boolean;
  tokenDecimals?: (assetAddress: string) => number;
  totalSupply?: bigint;
}

/** crvUSD and share units; the default is an operator that has minted nothing. */
interface LendOperatorScenario {
  factoryMinted: bigint;
  minted: bigint;
  shares: bigint;
  vaultShares: bigint;
  debt: bigint;
  cash: bigint;
  collateral: bigint | null;
}

interface CrvUsdScenario {
  lendOperator?: LendOperatorScenario;
  llamma?: LlammaScenario;
  yieldBasis?: YieldBasisScenario;
  /** When present the run uses the HTTP Curve markets input with this payload. */
  curvePayload?: unknown;
}

function crvUsdNetwork(scenario: CrvUsdScenario): AdapterNetworkSpec {
  const llamma = scenario.llamma;
  const yb = scenario.yieldBasis;
  const marketCount = llamma?.marketCount ?? 0;
  const collateralFor = (marketId: number): TestHexAddress =>
    llamma?.collateralByIndex?.[marketId] ?? BTC_ASSET;
  const collateralSet = new Set<string>();
  for (let marketId = 0; marketId < marketCount; marketId += 1) collateralSet.add(collateralFor(marketId).toLowerCase());

  const ybMarketCount = yb?.marketCount ?? 0;
  const ybAssets = new Set<string>();
  for (let marketId = 0; marketId < ybMarketCount; marketId += 1) {
    ybAssets.add(yieldBasisMarketFor(marketId).assetAddress.toLowerCase());
  }

  const pricedKeys = [...collateralSet, ...ybAssets].map((address) => priceKey(address));
  const json: Record<string, unknown> = {};
  if (pricedKeys.length > 0) {
    json[priceUrl(pricedKeys)] = {
      coins: Object.fromEntries(
        [...new Set(pricedKeys)].map((assetKey) => [
          assetKey,
          {
            price: DEFAULT_COLLATERAL_PRICES[assetKey.slice("ethereum:".length)],
            timestamp: NOW_SEC,
            confidence: 0.99,
          },
        ]),
      ),
    };
  }
  if (scenario.curvePayload !== undefined) {
    json[CURVE_MARKETS_URL] = scenario.curvePayload;
  }

  const lend = scenario.lendOperator
    ?? { factoryMinted: 0n, minted: 0n, shares: 0n, vaultShares: 1n, debt: 0n, cash: 0n, collateral: 0n };
  json[priceUrl([priceKey(SREUSD)])] = {
    coins: { [priceKey(SREUSD)]: { price: 1.03, timestamp: NOW_SEC, confidence: 0.99 } },
  };
  const rpc: Record<string, AdapterRpcValue> = {
    [`${LEND_FACTORY}:markets(address)`]: LEND_OPERATOR,
    [`${CURVE_CONTROLLER_FACTORY}:debt_ceiling_residual(address)`]: lend.factoryMinted,
    [`${CRVUSD}:balanceOf(address)`]: (call: AdapterRpcCall) => call.data.endsWith(LEND_CONTROLLER.slice(2)) ? lend.cash : 0n,
    [`${LEND_OPERATOR}:mintedAmount()`]: lend.minted,
    [`${LEND_VAULT}:balanceOf(address)`]: lend.shares,
    [`${LEND_VAULT}:totalSupply()`]: lend.vaultShares,
    [`${LEND_CONTROLLER}:total_debt()`]: lend.debt,
    [`${SREUSD}:balanceOf(address)`]: (call: AdapterRpcCall) => call.data.endsWith(LEND_AMM.slice(2)) ? lend.collateral : 0n,
  };
  if (llamma) {
    rpc[`${CURVE_CONTROLLER_FACTORY}:n_collaterals()`] = marketCount;
    rpc[`${CURVE_CONTROLLER_FACTORY}:collaterals(uint256)`] = (call: AdapterRpcCall) => {
      const decoded = decodeFunctionData({ abi: CURVE_FACTORY_ABI, data: call.data as `0x${string}` });
      return collateralFor(Number(decoded.args[0] ?? 0n));
    };
    rpc[`${CURVE_CONTROLLER_FACTORY}:controllers(uint256)`] = LLAMMA_CONTROLLER;
    rpc[`${CURVE_CONTROLLER_FACTORY}:amms(uint256)`] = LLAMMA_AMM;
    rpc[`${LLAMMA_AMM}:min_band()`] = llamma.bandRange?.min ?? 0;
    rpc[`${LLAMMA_AMM}:max_band()`] = llamma.bandRange?.max ?? 0;
    rpc[`${LLAMMA_AMM}:active_band()`] = llamma.activeBand ?? 0;
    rpc[`${LLAMMA_AMM}:bands_y(int256)`] = bandAnswer(llamma.bandY, 10n ** 18n);
    rpc[`${LLAMMA_AMM}:bands_x(int256)`] = bandAnswer(llamma.bandX, 0n);
    for (const address of collateralSet) {
      rpc[`${address}:symbol()`] = symbolResult(address === ETH_ASSET.toLowerCase() ? "WETH" : "WBTC");
    }
  }
  // The required Yield Basis scope runs in both input modes, so market_count()
  // must always be answerable (default: no registered markets).
  rpc[`${YIELD_BASIS_FACTORY}:market_count()`] = yb?.failMarketCount ? null : ybMarketCount;
  if (yb) {
    rpc[`${YIELD_BASIS_FACTORY}:markets(uint256)`] = (call: AdapterRpcCall) => {
      const decoded = decodeFunctionData({ abi: YIELD_BASIS_FACTORY_ABI, data: call.data as `0x${string}` });
      const { assetAddress, ltAddress } = yieldBasisMarketFor(Number(decoded.args[0] ?? 0n));
      return encodeFunctionResult({
        abi: YIELD_BASIS_FACTORY_ABI,
        functionName: "markets",
        result: [assetAddress, assetAddress, assetAddress, ltAddress, assetAddress, assetAddress, assetAddress] as const,
      });
    };
    for (const address of ybAssets) {
      const isEth = address === ETH_ASSET.toLowerCase();
      rpc[`${address}:symbol()`] = symbolResult(isEth ? "WETH" : "WBTC");
      rpc[`${address}:decimals()`] = yb.tokenDecimals?.(address) ?? (isEth ? 18 : 8);
    }
    for (let marketId = 0; marketId < ybMarketCount; marketId += 1) {
      const { assetAddress, ltAddress } = yieldBasisMarketFor(marketId);
      rpc[`${ltAddress}:totalSupply()`] = yb.totalSupply ?? 1n;
      rpc[`${ltAddress}:preview_emergency_withdraw(uint256)`] = () => {
        const [assetAmount, feeAmount] = assetAddress.toLowerCase() === ETH_ASSET.toLowerCase()
          ? [10n * 10n ** 18n, 0n]
          : [2n * 10n ** 8n, 0n];
        return encodeFunctionResult({
          abi: YIELD_BASIS_LT_ABI,
          functionName: "preview_emergency_withdraw",
          result: [assetAmount, feeAmount],
        });
      };
    }
  }

  return { json, rpc };
}

async function runCrvUsd(scenario: CrvUsdScenario = {}, options: { validate?: false } = {}) {
  return runAdapter("crvusd", CRVUSD_COIN_ID, {
    network: crvUsdNetwork(scenario),
    ...(scenario.curvePayload !== undefined ? { config: HTTP_CRVUSD_INPUTS } : {}),
    nowSec: NOW_SEC,
    ...(options.validate === false ? { validate: false as const } : {}),
  });
}

describe("fetchCrvUsdReserves", () => {
  it("rejects untrusted LLAMMA market counts above the adapter cap before scheduling market reads", async () => {
    const run = runCrvUsd({
      llamma: { marketCount: 257 },
      yieldBasis: {},
    });

    await expect(run).rejects.toThrow(
      "crvUSD ControllerFactory n_collaterals invalid: 257 (max 256)",
    );
  });

  it("rejects LLAMMA band spans above the adapter cap before multicall dispatch", async () => {
    const network = installAdapterNetwork(crvUsdNetwork({
      llamma: { marketCount: 1, bandRange: { max: 2048 } },
      yieldBasis: {},
    }));
    const run = runAdapter("crvusd", CRVUSD_COIN_ID, { network, nowSec: NOW_SEC });

    await expect(run).rejects.toThrow(
      "crvUSD LLAMMA band span exceeds operational cap for market 0: 2049 > 2048",
    );
    // The rejection happens before any band read is scheduled and before any
    // DefiLlama price lookup.
    expect(network.rpcCalls.some((call) => call.selector === BANDS_Y_SELECTOR)).toBe(false);
    expect(network.rpcCalls.some((call) => call.selector === BANDS_X_SELECTOR)).toBe(false);
    expect(network.requests.some((request) => request.url.includes("prices/current") && !request.url.includes(SREUSD))).toBe(false);
  });

  it("streams aggregate LLAMMA band reads above the former global cap per market", async () => {
    const { result, network } = await runCrvUsd({
      llamma: { marketCount: 3, bandRange: { max: 1500 } },
      yieldBasis: {},
    });

    expect(result.metadata).toMatchObject({ directMarketCount: 3, directActiveMarketCount: 3 });
    // Active band 0: 1501 collateral reads plus the active band's crvUSD read
    // per market, every read inside a Multicall3 batch.
    const bandMembers = network.rpcCalls.filter(
      (call) => call.viaMulticall && (call.selector === BANDS_Y_SELECTOR || call.selector === BANDS_X_SELECTOR),
    );
    expect(bandMembers).toHaveLength(3 * 1502);
  });

  it("withholds the whole book when Yield Basis exceeds the adapter cap before scheduling market reads", async () => {
    const { result, network } = await runCrvUsd({
      curvePayload: {
        chains: {
          ethereum: {
            data: [curveMarket("WBTC", 100)],
          },
        },
      },
      yieldBasis: { marketCount: 257 },
    }, { validate: false });

    expect(result.slices).toEqual([]);
    expectWarningEffect(result, "yield-basis-incomplete", "fatal");
    expect(result.metadata).not.toHaveProperty("yieldBasisCollateralUsd");
    expect(result.metadata).not.toHaveProperty("yieldBasisCollateralPct");
    expect(network.rpcCalls.some((call) => call.selector === toFunctionSelector("markets(uint256)"))).toBe(false);
  });

  it("reads Yield Basis market descriptors and withdraw previews as Multicall3 waves", async () => {
    const { result, network } = await runCrvUsd({
      curvePayload: { chains: { ethereum: { data: [] } } },
      yieldBasis: { marketCount: 2 },
    });

    const marketsMembers = network.rpcCalls.filter(
      (call) => call.viaMulticall && call.selector === toFunctionSelector("markets(uint256)"),
    );
    expect(marketsMembers.map((call) => call.data.slice(-8))).toEqual(["00000000", "00000001"]);
    const withdrawPreviews = network.rpcCalls.filter(
      (call) => call.selector === toFunctionSelector("preview_emergency_withdraw(uint256)"),
    );
    expect(withdrawPreviews).toHaveLength(2);
    expect(withdrawPreviews.every((call) => call.viaMulticall)).toBe(true);
    expect(result.metadata).toMatchObject({
      yieldBasisMarketCount: 2,
      yieldBasisActiveMarketCount: 2,
      yieldBasisCollateralUsd: 300,
    });
  });

  it("reads both LLAMMA market collateral descriptors in one Multicall3 wave", async () => {
    const { result, network } = await runCrvUsd({
      llamma: { marketCount: 2, collateralByIndex: { 1: ETH_ASSET } },
      yieldBasis: {},
    });

    const collateralMembers = network.rpcCalls.filter(
      (call) => call.viaMulticall && call.selector === toFunctionSelector("collaterals(uint256)"),
    );
    expect(collateralMembers).toHaveLength(2);
    expect(result.metadata).toMatchObject({
      directMarketCount: 2,
      directActiveMarketCount: 2,
      directCollateralUsd: 110,
    });
  });

  it("loads Yield Basis markets onchain and merges them with direct Curve collateral", async () => {
    const { result } = await runCrvUsd({
      curvePayload: {
        chains: {
          ethereum: {
            data: [
              curveMarket("WBTC", 100),
              curveMarket("WETH", 50),
            ],
          },
        },
      },
      yieldBasis: { marketCount: 2 },
    });

    expect(result.slices).toEqual([
      expectedSlice("crvusd:btc", "Custodied BTC (ex: wBTC/cbBTC)", expect.closeTo(200 / 3, 8), "medium"),
      expectedSlice("crvusd:eth", "ETH", expect.closeTo(100 / 3, 8), "very-low"),
    ]);
    expect(result.metadata).toMatchObject({
      yieldBasisMarketCount: 2,
      yieldBasisActiveMarketCount: 2,
      yieldBasisCollateralUsd: 300,
    });
  });

  it.each(["http", "onchain"] as const)("withholds %s replacement rather than claiming zero Yield Basis on a failed read", async (mode) => {
    const { result, network } = await runCrvUsd({
      ...(mode === "onchain" ? { llamma: { marketCount: 1 } } : { curvePayload: {
        chains: {
          ethereum: {
            data: [curveMarket("WBTC", 100)],
          },
        },
      } }),
      yieldBasis: { failMarketCount: true },
    }, { validate: false });

    expect(result.slices).toEqual([]);
    expectWarningEffect(result, "yield-basis-incomplete", "fatal");
    expect(result.metadata).not.toHaveProperty("yieldBasisActiveMarketCount");
    expect(result.metadata).not.toHaveProperty("yieldBasisCollateralUsd");
    expect(result.metadata).not.toHaveProperty("yieldBasisCollateralPct");
    expect(result.metadata?.details).toMatchObject({ measuredDirectCollateralUsd: 100 });
    expect(network.rpcCalls.some((call) => call.selector === toFunctionSelector("market_count()"))).toBe(true);
    expect(network.rpcCalls.some((call) => call.selector === toFunctionSelector("markets(uint256)"))).toBe(false);
  });

  it("withholds the whole book when Yield Basis token decimals are out of bounds", async () => {
    const { result, network } = await runCrvUsd({
      curvePayload: {
        chains: {
          ethereum: {
            data: [curveMarket("WBTC", 100)],
          },
        },
      },
      yieldBasis: { marketCount: 1, tokenDecimals: () => 37 },
    }, { validate: false });

    expect(result.slices).toEqual([]);
    expectWarningEffect(result, "yield-basis-incomplete", "fatal");
    expect(result.metadata).not.toHaveProperty("yieldBasisActiveMarketCount");
    expect(network.rpcCalls.some((call) => call.selector === toFunctionSelector("decimals()"))).toBe(true);
    expect(network.requests.some((request) => request.url.includes("prices/current") && !request.url.includes(SREUSD))).toBe(false);
  });

  it.each([0, 1])("publishes observed empty Yield Basis as measured zero (%s registered markets)", async (marketCount) => {
    const { result } = await runCrvUsd({
      llamma: { marketCount: 1 }, yieldBasis: { marketCount, totalSupply: 0n },
    });
    expect(result.slices).toEqual([expectedSlice("crvusd:btc", "Custodied BTC (ex: wBTC/cbBTC)", 100, "medium")]);
    expect(result.warnings).toEqual([]);
    expect(result.metadata).toMatchObject({ yieldBasisCollateralUsd: 0, yieldBasisCollateralPct: 0 });
  });

  it("reads LLAMMA collateral at or above the active band and crvUSD at or below it", async () => {
    const { result, network } = await runCrvUsd({
      llamma: {
        marketCount: 1,
        bandRange: { min: 0, max: 9 },
        activeBand: 4,
        // Nonzero on every band, so reading an axis outside its side would inflate the totals.
        bandY: (band) => BigInt(band + 1) * 10n ** 18n,
        bandX: 10n ** 18n,
      },
      yieldBasis: {},
    });

    expect(result.slices).toEqual([expectedSlice("crvusd:btc", "Custodied BTC (ex: wBTC/cbBTC)", 100, "medium")]);
    // Bands 4..9 hold (5 + 6 + 7 + 8 + 9 + 10) collateral units at the $100 default price;
    // bands 0..4 hold one crvUSD each.
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      directMarketCount: 1,
      directActiveMarketCount: 1,
      directCollateralUsd: 4500,
      softLiquidatedCrvUsdUsd: 5,
      bandReadCount: 10,
    });
    const bandMembers = network.rpcCalls.filter(
      (call) => call.selector === BANDS_Y_SELECTOR || call.selector === BANDS_X_SELECTOR,
    );
    expect(bandMembers.every((call) => call.viaMulticall)).toBe(true);
    expect(bandMembers.filter((call) => call.selector === BANDS_Y_SELECTOR).map(bandOf)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(bandMembers.filter((call) => call.selector === BANDS_X_SELECTOR).map(bandOf)).toEqual([0, 1, 2, 3, 4]);
  });

  it.each([
    { collateralUsd: 100, collateral_token: { symbol: "WBTC" } },
    { collateral_amount_usd: null, collateral_token: { symbol: "WBTC" } },
  ])("fails closed with a fatal completeness warning when a Curve market collateral amount is unreadable %j", async (badMarket) => {
    // Upstream drift: collateral_amount_usd renamed/dropped/null must not publish a
    // silently empty collateral mix.
    const { result } = await runCrvUsd({
      curvePayload: {
        chains: {
          ethereum: {
            data: [badMarket, { collateral_amount_usd: "100", collateral_token: { symbol: "WETH" } }],
          },
        },
      },
    }, { validate: false });

    expect(result.slices).toEqual([]);
    expectWarningEffect(result, "curve-markets-incomplete", "fatal");
  });

  describe("Curve lend operator", () => {
    const E18 = 10n ** 18n;
    // The operator owns three quarters of the vault: 60 minted, 20 lent, 60 idle, 24 sreUSD across all lenders.
    const LEND = {
      factoryMinted: 60n * E18, minted: 60n * E18, shares: 3n, vaultShares: 4n,
      debt: 20n * E18, cash: 60n * E18, collateral: 24n * E18,
    };

    it("adds the operator's share of sreUSD collateral and keeps idle crvUSD out of the mix", async () => {
      const { result } = await runCrvUsd({ llamma: { marketCount: 1 }, yieldBasis: {}, lendOperator: LEND });
      const collateralUsd = 24 * 0.75 * 1.03;
      expect(result.slices).toEqual([
        expectedSlice("crvusd:btc", "Custodied BTC (ex: wBTC/cbBTC)", expect.closeTo(10_000 / (100 + collateralUsd), 8), "medium"),
        expectedSlice("crvusd:sreusd", "sreUSD (Resupply savings, Curve lending market)", expect.closeTo(100 * collateralUsd / (100 + collateralUsd), 8), "high"),
      ]);
      // reUSD is mostly backed by crvUSD: a link here would close a dependency circle.
      expect(result.slices.every((slice) => slice.coinId === undefined)).toBe(true);
      expect(result.metadata).toMatchObject({
        lendOperatorMintedCrvUsd: 60, lendOperatorLentCrvUsd: 15, lendOperatorIdleCrvUsd: 45, unknownExposurePct: 0,
      });
    });

    it("shows operator mint outside the reviewed market as unmapped", async () => {
      const { result } = await runCrvUsd({
        llamma: { marketCount: 1 }, yieldBasis: {}, lendOperator: { ...LEND, factoryMinted: 160n * E18, collateral: 0n },
      }, { validate: false });
      expect(result.metadata).toMatchObject({ unknownExposurePct: 50 });
      expectWarningEffect(result, "unknown-market", "degraded");
    });

    it.each([
      ["an unreadable leg", { collateral: null }, /lend operator/],
      ["more operator debt than the factory minted", { factoryMinted: 1n }, /accounting is inconsistent/],
    ])("rejects the whole book on %s", async (_label, override, message) => {
      await expect(runCrvUsd({ llamma: { marketCount: 1 }, yieldBasis: {}, lendOperator: { ...LEND, ...override } }))
        .rejects.toThrow(message);
    });
  });
});
